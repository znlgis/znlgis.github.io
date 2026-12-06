---
layout: default
title: 第07章 PyTorchGeometric转换与异构图
---

# 第07章 PyTorchGeometric转换与异构图

> 本章导读：上一章把 GeoDataFrame 变成 NetworkX 图，节点是任意可哈希对象；到了 PyTorch Geometric（下称 PyG），节点必须是 `0..N-1` 的整数行号，边必须是一个 `2 x E` 的 `edge_index` 张量，异构关系则要拆成 `HeteroData` 的多组存储。`city2graph/graph.py` 里的 `gdf_to_pyg` / `pyg_to_gdf` / `pyg_to_nx` / `nx_to_pyg` 四个函数负责这条边界，元数据 `GraphMetadata` 记录所有「表里有什么、张量第几列对应哪个字段」的映射。这一章逐条拆解参数、数据结构与往返陷阱，并给出可直接训练的异构图示例。

---

## 7.1 PyG 转换层的定位

### 7.1.1 与 NetworkX 转换的差别

| 维度 | NetworkX（第 6 章） | PyG（本章） |
| --- | --- | --- |
| 节点标识 | 任意可哈希对象，转换时重编号 | 必须是 `0..N-1` 连续整数，即张量行号 |
| 边的表示 | `(u, v)` 对 + 属性字典 | `edge_index`（`long` 类型，形状 `[2, E]`） |
| 属性 | Python 对象，保留原值 | 只保留**数值列**，堆成 `float32` 张量 |
| 几何 | 以 Shapely 对象存在节点 / 边属性里 | 不直接存；节点位置压成 `pos` 张量，几何可选序列化成 WKB 十六进制字符串 |
| 有向性 | 由图的类决定 | 由 `edge_index` 是否对称决定；`directed=False` 时自动补反向边 |
| 异构 | 单图 + `node_type` / `edge_type` 属性 | `HeteroData` 的多组子存储，类型是键 |
| 用途 | 图算法、可视化 | GNN 训练与推理 |

关键差异在属性：PyG 只吃数值。字符串列、几何列、日期列都不会进 `x`，它们要么被丢弃、要么留在元数据里用于反转换。

### 7.1.2 依赖与可选性

PyG 是可选依赖，`pyproject.toml` 里分成了多组 extras：

| extra | torch | torchvision | torch_geometric | 适用 |
| --- | --- | --- | --- | --- |
| `cpu` | `>=2.13.0` | `>=0.28.0` | `>=2.8.0` | 无 GPU 的开发机、CI |
| `cu126` | `>=2.13.0` | `>=0.28.0` | `>=2.8.0` | CUDA 12.6 |
| `cu128` | `>=2.11.0` | `>=0.26.0` | `>=2.8.0` | CUDA 12.8（版本受限） |
| `cu130` | `>=2.13.0` | `>=0.28.0` | `>=2.8.0` | CUDA 13.0 |
| `cu132` | `>=2.13.0` | `>=0.28.0` | `>=2.8.0` | CUDA 13.2 |

安装写法：

```bash
# CPU 版本
pip install "city2graph[cpu]"

# CUDA 12.6 版本
pip install "city2graph[cu126]"
```

用 uv 时 extras 冲突由 `[tool.uv].conflicts` 保证互斥，一次只能选一个。

### 7.1.3 is_torch_available

`graph.py` 在模块加载时尝试导入 torch 与 torch_geometric，结果存进模块级标志 `TORCH_AVAILABLE`。对外暴露的检测函数是：

```python
from city2graph.graph import is_torch_available

print(is_torch_available())   # True / False
```

返回 `False` 说明二者至少缺一个。此时调用 `gdf_to_pyg` 会抛 `ImportError`（消息来自 `TORCH_ERROR_MSG`），而不是 `AttributeError`。建议在脚本入口做一次检测：

```python
from city2graph.graph import is_torch_available

if not is_torch_available():
    raise SystemExit("需要安装 PyTorch Geometric: pip install 'city2graph[cpu]'")

from city2graph import gdf_to_pyg
```

`is_torch_available` 只负责探测，不做延迟导入；一旦为 `True`，后续所有函数直接用已导入的模块。

---

## 7.2 gdf_to_pyg：参数全表

### 7.2.1 函数签名

```python
from city2graph import gdf_to_pyg

data = gdf_to_pyg(
    nodes,
    edges=None,
    node_feature_cols=None,
    node_label_cols=None,
    edge_feature_cols=None,
    device=None,
    dtype=None,
    keep_geom=True,
    directed=False,
    reverse_edge_types="auto",
    multigraph=False,
)
```

### 7.2.2 参数说明

| 参数 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `nodes` | `GeoDataFrame` 或 `dict[str, GeoDataFrame]` | 必填 | 单表为同构图；字典为异构图 |
| `edges` | `GeoDataFrame` / `dict[tuple, GeoDataFrame]` / `None` | `None` | 边表，形态必须与 nodes 一致 |
| `node_feature_cols` | `list[str]` 或 `dict[str, list[str]]` | `None` | 作为 `x` 的列；异构时按类型给字典 |
| `node_label_cols` | `list[str]` 或 `dict[str, list[str]]` | `None` | 作为 `y` 的列（监督学习标签） |
| `edge_feature_cols` | `list[str]` 或 `dict[tuple, list[str]]` | `None` | 作为 `edge_attr` 的列；异构时按边类型给字典 |
| `device` | `str` / `torch.device` / `None` | `None` | `None` 时自动选 CUDA（若可用），否则 CPU |
| `dtype` | `torch.dtype` / `None` | `None` | 浮点张量类型，`None` 时用 `torch.float32` |
| `keep_geom` | `bool` | `True` | 是否把原始几何序列化进元数据，用于精确反转换 |
| `directed` | `bool` 或 `dict[tuple, bool]` | `False` | `False` 时补反向边并在反转换时去重；异构可按边类型分别设置 |
| `reverse_edge_types` | `auto` / `dict` / `None` | `auto` | 异构跨类型无向边的反向存储命名策略 |
| `multigraph` | `bool` | `False` | 两级边索引是否提升为带 key 的多重边契约 |

### 7.2.3 类型约束（容易忽略）

| 场景 | 约束 | 违反时报错 |
| --- | --- | --- |
| 同构图 | `node_feature_cols` 必须是 `list`，不能是 dict | `TypeError: node_feature_cols must be a list for homogeneous graphs` |
| 同构图 | `directed` 必须是 `bool`，不能是 dict | `TypeError: directed must be a bool for homogeneous graphs, not a dict` |
| 异构图 | 三个 cols 参数必须是 dict（或 `None`） | `TypeError: ... must be a dict for heterogeneous graphs` |
| 异构图 | `directed` 传 dict 时，键集合必须与边类型集合完全相等 | `ValueError`（缺键 / 多键都会报） |
| 同构图 | `nodes` 不能为 `None` | `ValueError: Nodes GeoDataFrame is required for PyG conversion` |
| 任何形态 | 非空节点表与边表 CRS 必须一致 | `ValueError: All GeoDataFrames must have the same CRS` |

最后一条有个例外：空表不参与 CRS 检查。因此「空节点表 + 有 CRS 的边表」不会报错，但会得到一个 0 节点的 `Data`。

### 7.2.4 边的输入校验（PyG 专用）

与 NetworkX 转换不同，PyG 转换对边表有更严格的校验，因为反向边会被物理复制进 `edge_index`，如果输入本身已经是双向的，就无法在反转换时区分「原始双向边」与「自动补出来的反向边」。

`_validate_edge_gdf_for_pyg` 的规则：

| 条件 | 检查内容 | 不通过时 |
| --- | --- | --- |
| 边表为空 | 直接跳过校验 | 无 |
| 索引 | 必须是至少两级的 `MultiIndex` | `ValueError: Edge GeoDataFrame index must be a MultiIndex with at least two levels (source, target)` |
| `directed=False` | 不能同时存在 `(u, v)` 与 `(v, u)` | `ValueError: Ambiguous undirected input: N node pair(s) appear in both directions` |
| `directed=False` | 不能有重复的无序键（平行边） | `ValueError: Parallel undirected edges detected` |
| `directed=True` | 不做上述两项检查 | 无 |
| 自环 | 永远允许，不算重复 | 无 |

当输入确实来自 OSMnx 这类有向数据源（双向街道存成两条反向行）时，有两条正确出路：

```python
from city2graph import canonicalize_edges, gdf_to_pyg

# 出路一：折叠成一条无向边
edges_undirected = canonicalize_edges(edges_gdf, duplicates="first")
data = gdf_to_pyg(nodes_gdf, edges_undirected, directed=False)

# 出路二：保留为真正的有向边
data_directed = gdf_to_pyg(nodes_gdf, edges_gdf, directed=True)
```

### 7.2.5 三级索引与 multigraph

| 边索引形态 | `multigraph` | 行为 |
| --- | --- | --- |
| 两级 `(u, v)` | `False` | 简单图契约；平行边被拒 |
| 两级 `(u, v)` | `True` | 自动生成整数 key，提升为三级契约，平行边保留 |
| 三级 `(u, v, key)` | 任意 | 保留原 key，平行边保留 |

反转换时三级索引会被还原。判断依据是元数据里的 `is_multigraph` 与 `edge_index_keys`。

---

## 7.3 Data 对象的结构

### 7.3.1 张量字段

同构图返回 `torch_geometric.data.Data`，字段由 `_convert_homogeneous` 固定构造：

```python
data = Data(x=x, edge_index=edge_index, edge_attr=edge_attr, y=y, pos=pos)
```

| 字段 | 形状 | dtype | 来源 | 说明 |
| --- | --- | --- | --- | --- |
| `x` | `[N, F]` | `float32`（或 `dtype` 指定） | `node_feature_cols` 指向的数值列 | 无特征时为 `[N, 0]`，不是 `None` |
| `pos` | `[N, 2]` | 同 `dtype` | 节点几何质心的 x / y | 总是存在（几何存在时） |
| `y` | `[N, L]` | 同 `dtype` | `node_label_cols` | 未指定标签时为 `None` |
| `edge_index` | `[2, E]` | `torch.long` | 边索引映射 | 无边时为 `[2, 0]` |
| `edge_attr` | `[E, K]` | 同 `dtype` | `edge_feature_cols` | 无特征时为 `[0, 0]` |
| `graph_metadata` | — | `GraphMetadata` | 转换时构造 | 非张量属性，反转换全靠它 |

注意 `x` 与 `edge_attr` 的「空」形态不一样：`x` 是 `[N, 0]`（行数正确，列数为 0），`edge_attr` 是 `[0, 0]`。写模型时要按 `x.size(1)` 判断输入维度，不能用 `x is None`。

### 7.3.2 元的三个关键字段

`graph_metadata.node_mappings` 记录节点 ID 映射，结构是：

```python
{
    "default": {
        "mapping": {"n1": 0, "n2": 1, ...},   # 原 ID -> 行号
        "id_col": "node_id",                   # 索引名
        "original_ids": ["n1", "n2", ...],     # 行号 -> 原 ID 的顺序表
    }
}
```

异构图的结构是 `{node_type: {mapping, id_col, original_ids}}`。

| 字段 | 用途 |
| --- | --- |
| `mapping` | 反查：给定原 ID 找行号 |
| `original_ids` | 顺序表：给定行号找原 ID（反转换直接用它重建索引） |
| `id_col` | 索引名，还原 `GeoDataFrame.index.name` |

另外两个关键字段是 `node_feature_cols` / `edge_feature_cols`：它们记录**实际进入张量的列顺序**，而不是用户请求的列顺序。因为非数值列会被静默丢弃，两者可能不同：

```python
converter_feature_cols = data.graph_metadata.node_feature_cols
print(converter_feature_cols)   # ['population', 'area']：只剩数值列
```

这个顺序决定了 `x[:, 0]` 是哪一列，反转换时也按它写回列名。

### 7.3.3 位置张量的两个细节

- `pos` 取的是**几何质心**。对 Point 节点就是坐标本身；对 Polygon / LineString 节点是质心。
- 如果 CRS 是地理坐标系（如 EPSG:4326），`_create_node_positions` 会先 `estimate_utm_crs()` 投影到 UTM 求质心，再转回原 CRS。这样避免在经纬度上直接算质心导致的偏移。

```python
import torch

data = gdf_to_pyg(nodes_gdf, edges_gdf)
print(data.pos.shape, data.pos.dtype)     # torch.Size([N, 2]) torch.float32
print(data.x.shape)                        # torch.Size([N, F])
print(data.edge_index.shape)               # torch.Size([2, E])
print(data.edge_index.dtype)               # torch.int64
```

### 7.3.4 不可训练的元数据

`graph_metadata` 挂在 `Data` 对象上，不属于 PyG 的 batch 拷贝范围。这意味着：

| 操作 | 元数据是否保留 |
| --- | --- |
| `Data.to(device)` | 保留（同一对象） |
| `Data.clone()` | 保留 |
| `DataLoader` 组 batch | 不保留（batch 是新对象） |
| 手动构造新 `Data` | 丢失（`validate_pyg` 会拒绝） |

所以「训练完把 batch 样本还原成 GeoDataFrame」这条路线不可行；要在 DataLoader 之外，用原始 `data` 做反转换。

---

## 7.4 特征列与数值化

### 7.4.1 只认数值列

`_create_features` 的核心是 `_numeric_feature_columns`：

```python
numeric = gdf.select_dtypes(include=np.number).columns
valid = [c for c in requested if c in numeric]
```

含义：请求的列里，只有数值列会进张量，其余**静默丢弃**，不报错、不警告。这既是便利也是陷阱：

```python
data = gdf_to_pyg(
    nodes_gdf,
    edges_gdf,
    node_feature_cols=["population", "name", "area"],   # name 是字符串
)
print(data.x.shape[1])                              # 2
print(data.graph_metadata.node_feature_cols)        # ['population', 'area']
```

排查建议：转换后立刻对比 `data.x.shape[1]` 与 `len(node_feature_cols)`，不相等就说明有列被丢了。

### 7.4.2 类型混杂时的转换路径

`_create_features` 对列 dtype 有两种处理：

| 情况 | 处理 | 后果 |
| --- | --- | --- |
| 所有列 dtype 相同 | `features.to_numpy(dtype=numpy_dtype, copy=True)` | 快，无额外开销 |
| dtype 混杂或出现 ExtensionDtype | 先 `to_numpy()` 再 `astype(numpy_dtype)` | 慢一些，但保留四舍五入与可空类型的转换语义 |

实践上应尽量让特征列 dtype 一致（统一 `float32` 或 `float64`），既快又避免精度漂移。

### 7.4.3 分类变量怎么处理

PyG 的 `x` 是浮点张量，不能直接塞字符串。三种做法：

| 做法 | 写法 | 适用 |
| --- | --- | --- |
| 独热编码 | `pd.get_dummies` 后把列加入 `node_feature_cols` | 类别数少（< 20） |
| 序号编码 | `astype("category").cat.codes` | 树模型 / 嵌入层前处理 |
| 作为标签 | 放进 `node_label_cols`，自己做 `CrossEntropy` | 分类任务 |

```python
import pandas as pd

nodes_enc = nodes_gdf.copy()
nodes_enc["use_code"] = nodes_enc["use"].astype("category").cat.codes.astype("float32")
nodes_enc = pd.concat(
    [nodes_enc, pd.get_dummies(nodes_enc["use"], prefix="use").astype("float32")],
    axis=1,
)
data = gdf_to_pyg(
    nodes_enc,
    edges_gdf,
    node_feature_cols=["population", "area"] + [c for c in nodes_enc.columns if c.startswith("use_")],
)
```

### 7.4.4 缺失值

数值列里的 `NaN` 会被原样写进张量，成为 `float32 nan`。GNN 前向传播里 `nan` 会污染整层输出，必须在转换前处理：

```python
nodes_filled = nodes_gdf.copy()
nodes_filled["population"] = nodes_filled["population"].fillna(0.0)
nodes_filled["area"] = nodes_filled["area"].fillna(nodes_filled["area"].median())

data = gdf_to_pyg(nodes_filled, edges_gdf, node_feature_cols=["population", "area"])
assert not torch.isnan(data.x).any(), "特征里仍有 NaN"
```

### 7.4.5 归一化放在转换之前

`gdf_to_pyg` 不做任何缩放。标准化要么在 pandas 里做完再转，要么在 PyTorch 里用 `torch.nn.BatchNorm1d`。前者更可控，因为列的语义还看得见：

```python
from sklearn.preprocessing import StandardScaler

cols = ["population", "area"]
scaled = nodes_gdf.copy()
scaled[cols] = StandardScaler().fit_transform(scaled[cols])
data = gdf_to_pyg(scaled, edges_gdf, node_feature_cols=cols)
```

---

## 7.5 同构图完整示例

```python
import geopandas as gpd
import pandas as pd
import torch
from shapely.geometry import LineString, Point

from city2graph import gdf_to_pyg, pyg_to_gdf

# --- 1. 准备数据 ---
nodes = gpd.GeoDataFrame(
    {
        "population": [1200.0, 800.0, 450.0, 300.0],
        "area_ha": [12.5, 8.0, 4.5, 3.0],
        "district": ["A", "A", "B", "B"],       # 字符串列，不会进 x
    },
    geometry=[Point(0, 0), Point(1, 0), Point(2, 0), Point(1, 1)],
    index=pd.Index(["n1", "n2", "n3", "n4"], name="node_id"),
    crs="EPSG:3857",
)

edges = gpd.GeoDataFrame(
    {"length": [100.0, 120.0, 90.0]},
    geometry=[
        LineString([(0, 0), (1, 0)]),
        LineString([(1, 0), (2, 0)]),
        LineString([(0, 0), (1, 1)]),
    ],
    index=pd.MultiIndex.from_tuples(
        [("n1", "n2"), ("n2", "n3"), ("n1", "n4")], names=["src", "dst"]
    ),
    crs="EPSG:3857",
)

# --- 2. 转换 ---
data = gdf_to_pyg(
    nodes,
    edges,
    node_feature_cols=["population", "area_ha"],
    edge_feature_cols=["length"],
    node_label_cols=["population"],      # 示例：把人口当回归标签
    directed=False,
)

print(type(data).__name__)          # Data
print(data.x.shape)                 # torch.Size([4, 2])
print(data.y.shape)                 # torch.Size([4, 1])
print(data.pos.shape)               # torch.Size([4, 2])
print(data.edge_index.shape)        # torch.Size([2, 6])  ← 3 条边双向展开
print(data.edge_attr.shape)         # torch.Size([6, 1])

# --- 3. 反转换 ---
nodes_back, edges_back = pyg_to_gdf(data)
print(nodes_back.index.tolist())    # ['n1', 'n2', 'n3', 'n4']
print(edges_back.index.tolist())    # [('n1', 'n2'), ('n2', 'n3'), ('n1', 'n4')]
print(nodes_back["population"].tolist())   # 特征还原成列
print(edges_back["length"].tolist())       # 边特征还原成列
```

输出要点：

- `edge_index` 的列数是**输入边的两倍**，因为 `directed=False` 时每条边都被补了反向边；
- `edge_attr` 同样翻倍，反向边复制原边的属性；
- 反转换时按元数据里的 `edge_was_symmetrized` 去重，所以还原出的边表行数与输入一致；
- 特征列还原后用同名列写回，`population` 从张量第 0 列回来。

### 7.5.1 拆开 edge_index 看反向边

```python
print(data.edge_index)
# tensor([[0, 1, 1, 2, 0, 3],
#         [1, 0, 2, 1, 3, 0]])
```

前三条是原边 `(0,1) (1,2) (0,3)`，后三条是反向边 `(1,0) (2,1) (3,0)`。顺序是「全部原边 + 全部反向边」，而不是交替排列。

### 7.5.2 自环不会被复制

```python
edges_loop = gpd.GeoDataFrame(
    {"length": [10.0]},
    geometry=[LineString([(0, 0), (0, 0)])],
    index=pd.MultiIndex.from_tuples([("n1", "n1")], names=["src", "dst"]),
    crs="EPSG:3857",
)
data_loop = gdf_to_pyg(nodes, edges_loop, directed=False)
print(data_loop.edge_index.shape)    # torch.Size([2, 1])：自环保持一条
```

### 7.5.3 keep_geom 的两种模式

```python
data_keep = gdf_to_pyg(nodes, edges, keep_geom=True)
nodes_keep, edges_keep = pyg_to_gdf(data_keep)
print(edges_keep.geometry.iloc[0])   # LINESTRING (0 0, 1 0)：原始折线

data_flat = gdf_to_pyg(nodes, edges, keep_geom=False)
nodes_flat, edges_flat = pyg_to_gdf(data_flat)
print(edges_flat.geometry.iloc[0])   # LINESTRING (0 0, 1 0)：两端点连线
```

`keep_geom=True` 时几何被序列化成 WKB 十六进制字符串存进 `graph_metadata`（`node_geometries` / `edge_geometries`），反转换时反序列化。代价是内存：百万节点的 WKB 字符串很占地方。

### 7.5.4 device 与 dtype

```python
data_cpu = gdf_to_pyg(nodes, edges, node_feature_cols=["population"], device="cpu")
print(data_cpu.x.device)             # cpu

data_f64 = gdf_to_pyg(nodes, edges, node_feature_cols=["population"], dtype=torch.float64)
print(data_f64.x.dtype)              # torch.float64

# CUDA 不可用时显式指定会报错，不会静默回退
try:
    gdf_to_pyg(nodes, edges, device="cuda")
except ValueError as exc:
    print("CUDA 不可用:", exc)
```

`device=None` 时自动选 CUDA（若可用）。这个默认值在「有 GPU 的服务器上跑数据分析脚本」时会悄悄占用显存，做纯转换时建议显式传 `"cpu"`。
## 7.6 HeteroData：异构图的结构

### 7.6.1 三种存储

`HeteroData` 把图拆成「节点类型 × 边类型」两组字典：

```python
# 节点存储：node_type -> (x, pos, y)
data["building"].x
data["building"].pos

# 边存储：(src_type, rel_type, dst_type) -> (edge_index, edge_attr)
data["building", "adjacent_to", "building"].edge_index
data["building", "faced_to", "street"].edge_index
```

| 结构 | 键 | 内容 |
| --- | --- | --- |
| 节点存储 | `str`（节点类型） | `x`、`pos`、`y` |
| 边存储 | 三元组 `(源类型, 关系, 目标类型)` | `edge_index`、`edge_attr` |
| 全局属性 | `data.graph_metadata`、`data.crs` | 元数据与 CRS |

### 7.6.2 第一个异构图示例

```python
import geopandas as gpd
import pandas as pd
from shapely.geometry import LineString, Point

from city2graph import gdf_to_pyg

buildings = gpd.GeoDataFrame(
    {"height_m": [12.0, 9.0, 15.0], "floors": [4, 3, 5]},
    geometry=[Point(0, 0), Point(0, 50), Point(50, 0)],
    index=pd.Index(["b1", "b2", "b3"], name="building_id"),
    crs="EPSG:3857",
)
streets = gpd.GeoDataFrame(
    {"lanes": [2, 4], "length": [100.0, 80.0]},
    geometry=[Point(30, 0), Point(0, 30)],
    index=pd.Index(["s1", "s2"], name="street_id"),
    crs="EPSG:3857",
)

# 建筑之间的邻接
adj = gpd.GeoDataFrame(
    {"shared_wall_m": [0.0, 0.0]},
    geometry=[LineString([(0, 0), (0, 50)]), LineString([(0, 0), (50, 0)])],
    index=pd.MultiIndex.from_tuples([("b1", "b2"), ("b1", "b3")]),
    crs="EPSG:3857",
)
# 建筑到街道的临街面
faced = gpd.GeoDataFrame(
    {"footprint_m": [30.0, 30.0]},
    geometry=[LineString([(0, 0), (30, 0)]), LineString([(0, 0), (0, 30)])],
    index=pd.MultiIndex.from_tuples([("b1", "s1"), ("b1", "s2")]),
    crs="EPSG:3857",
)

data = gdf_to_pyg(
    nodes={"building": buildings, "street": streets},
    edges={
        ("building", "adjacent_to", "building"): adj,
        ("building", "faced_to", "street"): faced,
    },
    node_feature_cols={
        "building": ["height_m", "floors"],
        "street": ["lanes", "length"],
    },
    edge_feature_cols={
        ("building", "adjacent_to", "building"): ["shared_wall_m"],
        ("building", "faced_to", "street"): ["footprint_m"],
    },
)

print(type(data).__name__)               # HeteroData
print(data.node_types)                   # ['building', 'street']
print(data.edge_types)                   # [('building', 'adjacent_to', 'building'), ...]
print(data["building"].x.shape)          # torch.Size([3, 2])
print(data["street"].x.shape)            # torch.Size([2, 2])
print(data["building", "adjacent_to", "building"].edge_index.shape)
print(data["building", "faced_to", "street"].edge_index.shape)
```

### 7.6.3 跨类型无向边：生成的反向存储

同类型无向边（`("building", "adjacent_to", "building")`）可以就地对称化：在 `edge_index` 里补 `(v, u)` 即可。

但跨类型无向边不行：`("building", "faced_to", "street")` 的反向边应该是 `(street, ?, building)`，而在同一个边存储里塞入 street→building 的索引会破坏「源类型 = building」的约定。因此 `gdf_to_pyg` 会**新建一个边存储**：

```python
print(data.edge_types)
# [('building', 'adjacent_to', 'building'),
#  ('building', 'faced_to', 'street'),
#  ('street', 'rev_faced_to', 'building')]     ← 自动生成

rev = data["street", "rev_faced_to", "building"]
print(rev.edge_index.shape)   # 与原始 faced_to 相同列数
```

命名规则由 `reverse_edge_types` 控制：

| 取值 | 行为 |
| --- | --- |
| `"auto"`（默认） | 生成 `(dst_type, "rev_<关系名>", src_type)` |
| `dict` | 按提供的映射生成；键是原边类型，值是反向边类型 |
| `None` | 严格模式：遇到无向跨类型边直接抛 `ValueError` |

手动指定映射的例子：

```python
data = gdf_to_pyg(
    nodes={"building": buildings, "street": streets},
    edges={("building", "faced_to", "street"): faced},
    directed=False,
    reverse_edge_types={
        ("building", "faced_to", "street"): ("street", "faces_back", "building")
    },
)
print(data.edge_types)
# [('building', 'faced_to', 'street'), ('street', 'faces_back', 'building')]
```

元数据里同时记录两个方向的映射：

| 字段 | 内容 |
| --- | --- |
| `reverse_edge_types` | 原类型 → 生成的反向类型 |
| `generated_reverse_edge_types` | 生成的反向类型 → 原类型 |
| `original_edge_types` | 用户输入的边类型列表（不含生成的） |

`pyg_to_gdf` 默认只还原 `original_edge_types`，生成的反向存储不会变成额外的边表。这是有意的设计：反向存储是给消息传递用的实现细节，不是数据。

### 7.6.4 按边类型分别指定有向性

异构图的 `directed` 可以传 dict，为每条关系单独决定：

```python
data = gdf_to_pyg(
    nodes={"building": buildings, "street": streets},
    edges={
        ("building", "adjacent_to", "building"): adj,
        ("building", "faced_to", "street"): faced,
    },
    directed={
        ("building", "adjacent_to", "building"): False,   # 无向
        ("building", "faced_to", "street"): True,         # 有向
    },
)
```

强制要求：dict 的键集合必须与 edges 的键集合**完全相等**，缺一个或多一个都会抛 `ValueError`：

```text
ValueError: directed dict is missing keys for edge types: {...}.
Provide a complete dictionary with one entry per edge type.
```

这条约束看似苛刻，实际是在防止「漏写一条关系导致它被当成有向」的静默错误。

---

## 7.7 pyg_to_gdf：反转换

### 7.7.1 函数签名

```python
from city2graph import pyg_to_gdf

result = pyg_to_gdf(
    data,
    node_types=None,
    edge_types=None,
    keep_geom=True,
    additional_node_cols=None,
    additional_edge_cols=None,
)
```

### 7.7.2 参数表

| 参数 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `data` | `Data` / `HeteroData` | 必填 | 待还原的 PyG 对象 |
| `node_types` | `str` / `list[str]` / `None` | `None` | 异构专用：只还原指定节点类型；`None` = 全部；`[]` = 不还原 |
| `edge_types` | `str` / `list[tuple]` / `None` | `None` | 异构专用：只还原指定边类型；字符串只在关系名唯一时有效 |
| `keep_geom` | `bool` | `True` | 是否使用元数据里序列化的几何 |
| `additional_node_cols` | `list` / `dict` | `None` | 额外从 PyG 属性里提取的节点字段 |
| `additional_edge_cols` | `list` / `dict` | `None` | 额外提取的边字段 |

### 7.7.3 返回形态

| 输入 | 返回 |
| --- | --- |
| `Data` | `(nodes_gdf, edges_gdf)`，无边时第二项可能是 `None` |
| `HeteroData` | `(nodes_dict, edges_dict)` |

与 `nx_to_gdf` 一致：异构永远是二元组字典。

### 7.7.4 选择性还原

```python
# 只要建筑节点和 faced_to 边
n_sub, e_sub = pyg_to_gdf(
    data,
    node_types=["building"],
    edge_types=[("building", "faced_to", "street")],
)
print(sorted(n_sub))       # ['building']
print(list(e_sub))         # [('building', 'faced_to', 'street')]
```

两条约束：

| 情况 | 结果 |
| --- | --- |
| 请求了不存在的节点类型 | `ValueError: Unknown node types requested` |
| 请求了生成的（反向）边类型 | `ValueError: Unknown edge types requested` |
| 关系名字符串匹配到多个边类型 | `ValueError: Edge relation must identify exactly one original edge type` |
| 同构图传 `node_types` / `edge_types` | `ValueError: Type selections are only supported for heterogeneous graphs` |

### 7.7.5 additional_cols 的用途

除了特征列，有时想从 PyG 属性里捞回一些非特征字段（例如 `pos` 派生的坐标、手工加的 `community` 张量）：

```python
import torch

# 手工给每类节点加一个额外张量属性
for ntype in data.node_types:
    n = data[ntype].num_nodes
    data[ntype].cluster = torch.arange(n, dtype=torch.long)

n_dict, e_dict = pyg_to_gdf(
    data,
    additional_node_cols={"building": ["cluster"], "street": ["cluster"]},
)
print(n_dict["building"]["cluster"].tolist())   # [0, 1, 2]
```

`additional_cols` 的提取走 `_extract_additional_columns`，支持一维张量（变成一列）和二维张量（变成多列，列名为 `属性名_0`、`属性名_1`）。

---

## 7.8 pyg_to_nx 与 nx_to_pyg

### 7.8.1 pyg_to_nx

```python
from city2graph import pyg_to_nx

G = pyg_to_nx(data, keep_geom=True)
print(type(G).__name__)         # Graph / DiGraph / MultiGraph 视元数据而定
print(G.number_of_nodes(), G.number_of_edges())
```

内部实现是 `pyg_to_gdf` → `gdf_to_nx`，因此返回的图带着完整的 City2Graph 元数据（`_original_index`、`node_type` 等）。

有向性判断逻辑：

| 元数据 `is_directed` | 结果 |
| --- | --- |
| `True` | `DiGraph` / `MultiDiGraph` |
| `False` | `Graph` / `MultiGraph` |
| dict 且值全相同 | 按该值 |
| dict 且值混杂 | 打 `UserWarning`，统一转成无向图 |

最后一行值得注意：异构混合有向性的图无法用单个 NetworkX 图表达，所以函数选择「降级为无向」并警告，而不是抛错。

多重边判断：

```python
metadata = data.graph_metadata
print(metadata.is_multigraph)     # bool 或 dict
```

如果 `edge_types` 里任意一张表的索引是三级，也会被识别为多重图。

### 7.8.2 同构图的节点 ID 还原

`pyg_to_nx` 对同构图有一个额外步骤：如果元数据里 `is_hetero=False`，会把图节点从 `0..N-1` 重标签回原始索引：

```python
data = gdf_to_pyg(nodes, edges, node_feature_cols=["population"])
G = pyg_to_nx(data)
print(list(G.nodes))     # ['n1', 'n2', 'n3', 'n4']：原始 ID
```

异构图不做重标签——异构图的节点 ID 在 PyG 阶段就已经按类型分段，无法压回单个 Index。

### 7.8.3 nx_to_pyg

```python
from city2graph import nx_to_pyg
import networkx as nx

G = nx.Graph(crs="EPSG:3857")
G.add_node(0, x=0.0, y=0.0, population=1000.0)
G.add_node(1, x=100.0, y=0.0, population=1500.0)
G.add_edge(0, 1, weight=0.5)

data = nx_to_pyg(
    G,
    node_feature_cols=["population"],
    edge_feature_cols=["weight"],
    device="cpu",
)
print(data.x.shape, data.edge_index.shape)
```

参数表（与 `gdf_to_pyg` 的差异部分）：

| 参数 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `graph` | `nx.Graph` | 必填 | 先过 `validate_nx` |
| `node_feature_cols` | `list[str]` | `None` | 只能同构（list） |
| `node_label_cols` | `list[str]` | `None` | 同上 |
| `edge_feature_cols` | `list[str]` | `None` | 同上 |
| `device` | `torch.device` / `str` | `None` | 同上 |
| `dtype` | `torch.dtype` | `None` | 同上 |
| `keep_geom` | `bool` | `True` | 同上 |
| `directed` | `bool` / `None` | `None` | **`None` 时按图类型推断** |

`directed` 的推断规则是本章最值得记住的一条：

| NetworkX 图类型 | `directed=None` 时的结果 |
| --- | --- |
| `nx.Graph` | 无向（补反向边） |
| `nx.MultiGraph` | 无向 |
| `nx.DiGraph` | 有向（保持原样） |
| `nx.MultiDiGraph` | 有向 |

内部流程分三步：`validate_nx(G)` → `nx_to_gdf(G)` → `gdf_to_pyg(...)`。所以图的元数据（`crs`、`is_hetero`）必须先齐备，否则第一步就抛错。

### 7.8.4 nx_to_pyg 的 x/y 坐标兼容

`validate_nx` 会把节点上的 `x` / `y` 属性批量转成 `pos`，因此从 OSMnx 来的图可以直接转：

```python
import osmnx as ox

G_osm = ox.graph_from_place("Liverpool, UK", network_type="drive")
G_und = ox.convert.to_undirected(G_osm)
data = nx_to_pyg(G_und, node_feature_cols=["street_count"], device="cpu")
print(data.x.shape, data.pos.shape)
```

注意 OSMnx 图默认是 `MultiDiGraph`，如果不做转换，`nx_to_pyg` 会按有向处理，`edge_index` 不补反向边，得到的是单向路网。

---

## 7.9 validate_pyg

### 7.9.1 校验链路

```python
from city2graph import validate_pyg

metadata = validate_pyg(data)
print(metadata.is_hetero, metadata.crs)
```

`validate_pyg` 失败时的典型报错对应关系：

| 输入问题 | 异常 |
| --- | --- |
| PyG 未安装 | `ImportError` |
| 不是 `Data` / `HeteroData` | `TypeError`（消息里带实际类型名） |
| 不是 City2Graph 生成的（缺 `graph_metadata`） | `ValueError: PyG object is missing 'graph_metadata' attribute` |
| `graph_metadata` 类型不对 | `TypeError: PyG object has 'graph_metadata' of incorrect type` |
| `HeteroData` 但元数据 `is_hetero=False` | `ValueError: Inconsistency detected` |
| `Data` 但元数据 `is_hetero=True` | `ValueError: Inconsistency detected` |
| 异构结构缺节点 / 边存储 | `ValueError`（来自 `_validate_hetero_structure`） |

最重要的一条是「缺 `graph_metadata` 就拒绝」。这意味着从别的库造出来的 `Data` 对象不能直接喂给 `pyg_to_gdf`，必须先经过 City2Graph 生成一次，或者手工构造完整的 `GraphMetadata`。

### 7.9.2 为什么不用 isinstance 判断

很多人会写：

```python
from torch_geometric.data import Data, HeteroData

if isinstance(data, Data):      # 异构时是 False，同构时是 True
    ...
```

这在 `HeteroData` 上有坑：`HeteroData` 并不是 `Data` 的子类。用 `validate_pyg` 的元数据判断更稳：

```python
metadata = validate_pyg(data)
if metadata.is_hetero:
    ...
```

---

## 7.10 往返一致性与典型陷阱

### 7.10.1 能精确往返与不能的内容

| 内容 | `keep_geom=True` | `keep_geom=False` |
| --- | --- | --- |
| 节点索引与名字 | 精确 | 精确 |
| 数值特征列 | 精确（`float32` 精度内） | 同左 |
| 字符串 / 分类列（未进特征） | **丢失** | 丢失 |
| 节点几何 | 精确（WKB） | 由 `pos` 重建为 Point |
| 边几何 | 精确 | 两端点连线 |
| 边属性（数值） | 精确 | 精确 |
| 边属性（非数值） | **丢失** | 丢失 |
| 平行边 | 视 `multigraph` 而定 | 同左 |
| 未指定为特征的数值列 | **丢失** | 丢失 |

注意最后一行：`gdf_to_pyg` 不会把「没被请求为特征」的数值列塞进任何张量。要保留它们，必须显式列进 `node_feature_cols` / `edge_feature_cols`，或走 `additional_cols`。

### 7.10.2 陷阱一：把字符串列当特征

```python
data = gdf_to_pyg(nodes, edges, node_feature_cols=["district", "population"])
print(data.x.shape[1])   # 1：district 被静默丢弃
```

不会报错。检查 `data.graph_metadata.node_feature_cols` 才能发现。

### 7.10.3 陷阱二：有向性写反导致边数翻倍

```python
data_und = gdf_to_pyg(nodes, edges, directed=False)
data_dir = gdf_to_pyg(nodes, edges, directed=True)
print(data_und.edge_index.shape[1], data_dir.edge_index.shape[1])   # 2E, E
```

如果误把已经双向的边表用 `directed=False` 转，会直接抛「Ambiguous undirected input」，这是好事。但如果是单向边表用 `directed=False` 转，模型看到的就是一个无向图——训练时不报错，只是语义错了。

### 7.10.4 陷阱三：自定义 Data 对象反转换失败

```python
import torch
from torch_geometric.data import Data

bad = Data(x=torch.randn(4, 2), edge_index=torch.tensor([[0, 1], [1, 0]]))
pyg_to_gdf(bad)
# ValueError: PyG object is missing 'graph_metadata' attribute.
```

解决方案只有两个：用 `gdf_to_pyg` 重新生成；或者手工构造 `GraphMetadata` 并挂上去（不推荐，字段太多容易漏）。

### 7.10.5 陷阱四：device 不匹配

```python
data = gdf_to_pyg(nodes, edges, node_feature_cols=["population"], device="cuda")
nodes_back, edges_back = pyg_to_gdf(data)   # 反转换会把张量搬回 CPU
```

反转换内部对张量做 `.cpu().numpy()`，所以 GPU 上训练的 `Data` 也能还原。但如果手工对 `data.x` 做了 `inplace` 修改（如 `data.x += 1`），反转换看到的是修改后的值，这通常是期望行为，偶尔是意外。

### 7.10.6 陷阱五：batch 之后无法还原

```python
from torch_geometric.loader import DataLoader

loader = DataLoader([data, data], batch_size=2)
batch = next(iter(loader))
# batch 是新的 Data 对象，graph_metadata 不在其中
pyg_to_gdf(batch)   # ValueError
```

batch 对象的 `graph_metadata` 属性不存在。要还原必须回到原始 `data`。

### 7.10.7 陷阱六：异构边索引的偏移

`HeteroData` 里每条边存储的 `edge_index` 是**该类型节点内部的局部行号**，不是全局编号：

```python
ei = data["building", "faced_to", "street"].edge_index
print(ei)
# building 行号在 [0, n_building) 内
# street 行号在 [0, n_street) 内
```

如果手工拼过全局编号再塞回去，会得到越界或错位的边。异构场景下永远用 `data[edge_type].edge_index` 的局部约定。

---

## 7.11 完整异构图训练示例

```python
import geopandas as gpd
import torch
from torch import nn
from shapely.geometry import LineString, Point

import city2graph as c2g

# ---------- 1. 准备两个图层 ----------
buildings = gpd.GeoDataFrame(
    {"height": [12.0, 9.0, 15.0, 6.0], "label": [1.0, 0.0, 1.0, 0.0]},
    geometry=[Point(0, 0), Point(0, 50), Point(50, 0), Point(50, 50)],
    index=[f"b{i}" for i in range(4)],
    crs="EPSG:3857",
)
streets = gpd.GeoDataFrame(
    {"lanes": [2.0, 4.0], "speed": [30.0, 50.0]},
    geometry=[Point(25, 0), Point(0, 25)],
    index=["s1", "s2"],
    crs="EPSG:3857",
)

adj = gpd.GeoDataFrame(
    geometry=[
        LineString([(0, 0), (0, 50)]),
        LineString([(0, 0), (50, 0)]),
        LineString([(50, 0), (50, 50)]),
    ],
    index=[("b0", "b1"), ("b0", "b2"), ("b2", "b3")],
    crs="EPSG:3857",
)
faced = gpd.GeoDataFrame(
    geometry=[
        LineString([(0, 0), (25, 0)]),
        LineString([(0, 0), (0, 25)]),
        LineString([(50, 0), (25, 0)]),
    ],
    index=[("b0", "s1"), ("b0", "s2"), ("b2", "s1")],
    crs="EPSG:3857",
)

# ---------- 2. 转 HeteroData ----------
data = c2g.gdf_to_pyg(
    nodes={"building": buildings, "street": streets},
    edges={
        ("building", "adjacent_to", "building"): adj,
        ("building", "faced_to", "street"): faced,
    },
    node_feature_cols={"building": ["height"], "street": ["lanes", "speed"]},
    node_label_cols={"building": ["label"]},
    directed={
        ("building", "adjacent_to", "building"): False,
        ("building", "faced_to", "street"): False,
    },
    device="cpu",
)

# ---------- 3. 定义最小异构图网络 ----------
from torch_geometric.nn import HeteroConv, SAGEConv, Linear

class MorphGNN(nn.Module):
    def __init__(self, hidden=16):
        super().__init__()
        self.proj = nn.ModuleDict({
            "building": Linear(1, hidden),
            "street": Linear(2, hidden),
        })
        self.conv1 = HeteroConv({
            ("building", "adjacent_to", "building"): SAGEConv((hidden, hidden), hidden),
            ("building", "faced_to", "street"): SAGEConv((hidden, hidden), hidden),
        }, aggr="sum")
        self.head = Linear(hidden, 1)

    def forward(self, data):
        x_dict = {k: self.proj[k](data[k].x) for k in data.node_types}
        x_dict = self.conv1(x_dict, data.edge_index_dict)
        x_dict = {k: v.relu() for k, v in x_dict.items()}
        return self.head(x_dict["building"]).squeeze(-1)

# ---------- 4. 训练 ----------
torch.manual_seed(0)
model = MorphGNN()
opt = torch.optim.Adam(model.parameters(), lr=0.05)
loss_fn = nn.BCEWithLogitsLoss()

for epoch in range(60):
    model.train()
    opt.zero_grad()
    logits = model(data)
    loss = loss_fn(logits, data["building"].y.squeeze(-1))
    loss.backward()
    opt.step()
    if epoch % 20 == 0:
        print(f"epoch={epoch:3d} loss={loss.item():.4f}")

# ---------- 5. 预测并写回表 ----------
model.eval()
with torch.no_grad():
    prob = torch.sigmoid(model(data)).numpy()

building_nodes, _ = c2g.pyg_to_gdf(data, node_types=["building"], edge_types=[])
building_nodes["pred"] = prob
print(building_nodes[["height", "pred"]])
```

这个例子暴露的四个要点：

1. `HeteroConv` 的输入必须覆盖**全部** `edge_types`，包括自动生成的 `("street", "rev_faced_to", "building")`。只写两条会漏掉反向存储。
2. 节点特征维度由 `node_feature_cols` 决定，构建投影层时要与 `data[ntype].x.shape[1]` 对齐。
3. 标签张量 `y` 是 `[N, 1]` 而不是 `[N]`，做 `BCEWithLogitsLoss` 前要 `squeeze(-1)`。
4. 写回表时用 `node_types=["building"], edge_types=[]`，避免把整张图都还原成 GeoDataFrame。

### 7.11.1 HeteroConv 与自动生成反向边

上面第 4 点的坑值得单独展开。如果只写用户输入的边类型：

```python
data.edge_types   # [adjacent_to, faced_to, rev_faced_to]
conv = HeteroConv({("building", "faced_to", "street"): SAGEConv(...)})
```

那么 `rev_faced_to` 这条边上的消息就不会传播，图模型实际只看了一半的连接。两种写法避免：

```python
# 写法一：显式写全
edge_types = data.edge_types
conv = HeteroConv({et: SAGEConv(...) for et in edge_types}, aggr="sum")

# 写法二：干脆把异构边转成有向，避免生成反向存储
data_directed = c2g.gdf_to_pyg(
    nodes={"building": buildings, "street": streets},
    edges={("building", "faced_to", "street"): faced},
    directed={("building", "faced_to", "street"): True},
)
print(data_directed.edge_types)   # 只有 faced_to
```

---

## 7.12 HeteroData 的检查与调试工具箱

### 7.12.1 逐层检查

`HeteroData` 的字符串表示只给出类型清单，具体张量形状要逐项看：

```python
def summarize_hetero(data):
    print("=== nodes ===")
    for ntype in data.node_types:
        store = data[ntype]
        print(f"{ntype:<12} N={store.num_nodes:>6}  x={tuple(store.x.shape) if store.x is not None else None}"
              f"  pos={tuple(store.pos.shape) if store.pos is not None else None}"
              f"  y={tuple(store.y.shape) if store.y is not None else None}")
    print("=== edges ===")
    for etype in data.edge_types:
        store = data[etype]
        print(f"{'->'.join(etype):<50} E={store.num_edges:>7}"
              f"  edge_index={tuple(store.edge_index.shape)}"
              f"  edge_attr={tuple(store.edge_attr.shape) if store.edge_attr is not None else None}")

summarize_hetero(data)
```

输出形如：

```text
=== nodes ===
building     N=     3  x=(3, 2)  pos=(3, 2)  y=(3, 1)
street       N=     2  x=(2, 2)  pos=(2, 2)  y=None
=== edges ===
building->adjacent_to->building              E=      0  edge_index=(2, 0)  edge_attr=(0, 1)
building->faced_to->street                   E=      2  edge_index=(2, 2)  edge_attr=(2, 1)
street->rev_faced_to->building               E=      2  edge_index=(2, 2)  edge_attr=(2, 1)
```

### 7.12.2 三个必查的不变量

| 不变量 | 检查代码 | 违反说明 |
| --- | --- | --- |
| 节点数一致 | `data[ntype].num_nodes == data[ntype].x.size(0)` | 手工插入张量时最容易错 |
| 边索引在范围内 | `ei.max() < data[src].num_nodes` | 拼错偏移量 |
| 边属性行数对齐 | `edge_attr.size(0) == edge_index.size(1)` | 特征列被过滤后未同步 |

```python
for etype in data.edge_types:
    src_t, _, dst_t = etype
    ei = data[etype].edge_index
    ea = data[etype].edge_attr
    n_src, n_dst = data[src_t].num_nodes, data[dst_t].num_nodes
    assert ei.shape[0] == 2, etype
    assert ei.numel() == 0 or (ei[0].max() < n_src and ei[1].max() < n_dst), etype
    if ea is not None and ei.numel():
        assert ea.size(0) == ei.size(1), etype
print("all invariants hold")
```

### 7.12.3 元数据自检

`GraphMetadata` 与 `HeteroData` 必须互相自洽：

```python
md = data.graph_metadata
print(md.is_hetero, md.node_types, md.edge_types)
print(md.original_edge_types)
print(md.generated_reverse_edge_types)
print(md.is_directed)          # 可能是 dict
print(md.node_feature_cols)    # 每类节点的实际特征列
```

| 字段 | 应满足 |
| --- | --- |
| `md.is_hetero` | 与 `isinstance(data, HeteroData)` 一致 |
| `md.node_types` | 与 `data.node_types` 相同且同序 |
| `md.edge_types` | 包含 `data.edge_types`（含生成的反向类型） |
| `md.original_edge_types` | 是 `data.edge_types` 的真子集（去掉反向类型） |
| `md.node_feature_cols[ntype]` | 长度等于 `data[ntype].x.size(1)` |

最后一条尤其有用：如果特征列长度与张量列数不一致，说明转换过程中有列被静默丢弃，必须回到原始表核对。

---

## 7.13 批次与 DataLoader 的边界

### 7.13.1 为什么 batch 无法反转换

PyG 的 `DataLoader` 会把多个 `Data` 拼成一个新对象：

| 字段 | batch 里的形状 | 说明 |
| --- | --- | --- |
| `x` | `[sum(N), F]` | 所有样本的节点特征拼接 |
| `edge_index` | `[2, sum(E)]` | 边索引整体平移 |
| `batch` | `[sum(N)]` | 每个节点属于哪个样本 |
| `ptr` | `[B+1]` | 每个样本节点数的前缀和 |
| `graph_metadata` | **不存在** | 不是 PyG 认识的标准属性 |

因此 `pyg_to_gdf(batch)` 必然抛「missing graph_metadata」。这不是 bug，是设计边界。

### 7.13.2 在训练循环外保留元数据

```python
from torch_geometric.loader import DataLoader

# 正确的做法：保留原始 data 列表，batch 只用于训练
dataset = [data_i for data_i in my_data_list]
loader = DataLoader(dataset, batch_size=8, shuffle=True)

for batch in loader:
    logits = model(batch)          # 只用张量
    loss = loss_fn(logits, batch.y)

# 需要还原某条样本时，回到 dataset[idx]
nodes_i, edges_i = c2g.pyg_to_gdf(dataset[0])
```

### 7.13.3 异构图 batch 的注意点

异构图 `HeteroData` 的 batch 会为每种类型保留独立存储：

```python
for batch in loader:
    print(batch["building"].batch.shape)      # [sum(N_building)]
    print(batch["building", "faced_to", "street"].edge_index.shape)
    break
```

| 陷阱 | 后果 |
| --- | --- |
| 在 batch 上调用 `data.node_types` 并假设索引是本地行号 | 实际是全局拼接后的行号 |
| 用 batch 的 `edge_index` 做可视化 | 坐标对不上（pos 也被拼接了） |
| 在 batch 上算节点中心性 | 得到的是整批图的中心性，不是单图 |

---

## 7.14 常见 GNN 输入约定对照表

### 7.14.1 同构图

| 用途 | 输入 | 形状 |
| --- | --- | --- |
| GCN / GraphSAGE | `(x, edge_index)` | `([N,F], [2,E])` |
| GAT | `(x, edge_index)` | 同上 |
| 带边权 | `(x, edge_index, edge_attr)` | `edge_attr: [E,1]` |
| 图级回归 | `(x, edge_index, batch)` | 需 `global_mean_pool` |
| 节点回归 | `(x, edge_index)` 输出 `[N,1]` | 与 `y` 对齐 |

### 7.14.2 异构图

| 用途 | 输入 | 说明 |
| --- | --- | --- |
| `HeteroConv` | `(x_dict, edge_index_dict)` | 键必须覆盖全部 `data.edge_types` |
| `to_hetero` | 包装同构模型 | 需要 `metadata=(node_types, edge_types)` |
| 类型特定编码 | `nn.ModuleDict` 按 `node_types` 建 | 每类特征维度可不同 |

```python
from torch_geometric.nn import to_hetero

gnn = SAGEConv((-1, -1), 16)
hetero_model = to_hetero(gnn, metadata=(data.node_types, data.edge_types))
out = hetero_model(data.x_dict, data.edge_index_dict)
```

`to_hetero` 的 `metadata` 必须用 `data.edge_types`，而不是 `original_edge_types`——否则生成的反向存储会被漏掉，运行时直接报缺少输入。



### 7.14.3 损失函数与标签形状对照

`y` 的形状由 `node_label_cols` 的列数决定，常见组合如下：

| 任务 | `node_label_cols` | `y.shape` | 损失函数 | 说明 |
| --- | --- | --- | --- | --- |
| 二分类 | 1 列（0/1） | `[N, 1]` | `BCEWithLogitsLoss` | 输出 `[N,1]`，不要 squeeze 后再算 |
| 多分类 | 1 列（整数编码） | `[N, 1]` | `CrossEntropyLoss` | 需 `y.squeeze(-1).long()` |
| 多标签 | k 列（0/1） | `[N, k]` | `BCEWithLogitsLoss` | 每列独立二分类 |
| 回归 | 1 列 | `[N, 1]` | `MSELoss` / `L1Loss` | 输出保持 `[N,1]` |
| 多目标回归 | k 列 | `[N, k]` | `MSELoss` | — |

最常见的报错是形状不匹配：

```text
RuntimeError: Target size (torch.Size([N])) must be the same as input size (torch.Size([N, 1]))
```

修法是显式对齐，而不是到处 `squeeze`：

```python
logits = model(data)                     # [N, 1]
target = data.y                          # [N, 1]
loss = loss_fn(logits, target)           # 直接对齐

# 多分类时则相反：CrossEntropyLoss 期望 [N] 的 long
logits_cls = model(data)                 # [N, C]
loss_cls = nn.CrossEntropyLoss()(logits_cls, data.y.squeeze(-1).long())
```

### 7.14.4 从 PyG 回到表的三种落地方式

训练与推理的结果最终都要回到 GIS 世界。三种落地方式各有适用场景：

| 方式 | 做法 | 优点 | 缺点 |
| --- | --- | --- | --- |
| 整体还原 | `pyg_to_gdf(data)` | 一步到位，几何与属性齐全 | 只为加一列也付全量代价 |
| 选择性还原 | `pyg_to_gdf(data, node_types=[...])` | 只重建需要的类型 | 异构边不还原 |
| 索引对齐回写 | 只用 `original_ids` 把预测值贴回原表 | 最快，不动几何 | 需自己处理顺序 |

第三种最常用，写法是：

```python
import numpy as np

md = data.graph_metadata
pred = model(data).detach().cpu().numpy().ravel()          # 顺序与 data 的行号一致
orig_ids = md.node_mappings["default"]["original_ids"]     # 行号 -> 原索引

result = nodes_gdf.copy()
result["pred"] = np.nan
result.loc[orig_ids, "pred"] = pred
print(result["pred"].notna().sum(), "/", len(result))
```

这段代码利用了 `original_ids` 的顺序性：它是按张量行号排列的原索引列表，所以可以直接 `loc` 赋值。异构场景把 `node_mappings` 换成 `node_mappings[ntype]` 即可。



---

## 7.15 常见错误速查表

| 现象 | 原因 | 排查 | 修复 |
| --- | --- | --- | --- |
| `ImportError` 提示需要 PyG | 未安装 extras | `is_torch_available()` | `pip install "city2graph[cpu]"` |
| `TypeError: node_feature_cols must be a list for homogeneous graphs` | 同构图传了 dict | `type(node_feature_cols)` | 改成 list |
| `TypeError: directed must be a bool for homogeneous graphs` | 同构图传了 dict | 同上 | 改成 bool |
| `ValueError: Ambiguous undirected input` | 边表本身双向 / 来自 OSMnx | 看 `index` 是否有 `(u,v)` 与 `(v,u)` | `canonicalize_edges` 或 `directed=True` |
| `ValueError: Parallel undirected edges detected` | 有平行边但 `multigraph=False` | `index.duplicated()` | `multigraph=True` 或去重 |
| `x` 少了几列 | 非数值列被静默丢弃 | 对比 `data.x.shape[1]` 与请求列数 | 先编码成数值 |
| `edge_index` 列数是预期两倍 | `directed=False` 补了反向边 | 检查 `directed` 语义 | 明确传 `directed` |
| `HeteroConv` 输出形状不对 | 漏了生成的反向边类型 | `data.edge_types` | 用 `data.edge_types` 动态建层 |
| `pyg_to_gdf` 抛 `missing 'graph_metadata'` | 非 City2Graph 生成 / batch 对象 | `hasattr(data, "graph_metadata")` | 用原始 `data` |
| `ValueError: Unknown edge types requested` | 请求了生成的反向边 | `data.graph_metadata.original_edge_types` | 只请求 original 类型 |
| 还原后字符串列消失 | 非数值列不进张量 | `graph_metadata.node_feature_cols` | 从原始表 `merge` 回来 |
| CUDA 不可用但默认走 CUDA | `device=None` 自动选择 | `torch.cuda.is_available()` | 显式 `device="cpu"` |

---

## 7.16 小结

- PyG 只吃数值：`x` / `edge_attr` 由数值列堆成，字符串与非数值列静默丢弃并记录在元数据里。
- 节点编号是 `0..N-1` 行号，原始 ID 存在 `node_mappings`；反转换靠 `original_ids` 顺序表还原。
- `directed=False` 会物理复制反向边；输入本身双向或含平行边会被拒绝，需先 `canonicalize_edges` 或改 `directed=True`。
- 异构图的跨类型无向边会生成 `(dst, "rev_<rel>", src)` 反向存储，`reverse_edge_types` 可定制命名，`None` 为严格模式。
- `pyg_to_gdf` 只还原原始边类型；生成的反向存储不会变成额外表。
- `nx_to_pyg` 先 `validate_nx` 再 `nx_to_gdf` 再 `gdf_to_pyg`，`directed=None` 时按 NetworkX 图类型推断。
- `validate_pyg` 是唯一可靠的类型与元数据校验入口；缺 `graph_metadata` 的对象一律拒绝。
- batch 之后的 `Data` 不带元数据，无法反转换；要还原请留在原始 `data` 上。

### 练习

1. 构造一个含 4 个节点、3 条边的同构图，分别用 `directed=True/False` 转换，观察 `edge_index` 与 `edge_attr` 的列数关系。
2. 给边表加一个三级 `MultiIndex`（带 key），用 `multigraph=True` 转 PyG，再用 `pyg_to_gdf` 还原，验证 key 是否保留。
3. 构造一个 `("building","faced_to","street")` 无向异构边，分别用 `reverse_edge_types="auto"` / 自定义 dict / `None` 转换，记录三种结果。
4. 用 `pyg_to_nx` 把一个异构 `HeteroData` 转成 NetworkX，观察混合有向性时是否会触发 `UserWarning`。

---

> 下一章转向城市形态：`morphological_graph` 把建筑、地块镶嵌与街道段组织成三类节点、三种关系的异构图。本章学到的 `HeteroData` 结构、边类型三元组、无向边的反向存储，都会在那里以真实数据规模出现。

---

<div class="chapter-nav">
  <a href="https://znlgis.github.io/gis/tutorial/city2graph/第06章-图转换与NetworkX互操作/" class="chapter-nav__prev">← 上一章</a>
  <a href="https://znlgis.github.io/gis/tutorial/city2graph/" class="chapter-nav__dir">目录</a>
  <a href="https://znlgis.github.io/gis/tutorial/city2graph/第08章-形态学图基础/" class="chapter-nav__next">下一章 →</a>
</div>
