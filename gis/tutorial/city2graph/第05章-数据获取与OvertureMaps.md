---
layout: default
title: 第05章 数据获取与OvertureMaps
---

# 第05章 数据获取与OvertureMaps


> 本章导读：City2Graph 的数据入口只有三个函数——`load_overture_data`、`get_boundaries`、`process_overture_segments`。但真正决定后续建图质量的，是它们背后的细节：CLI 怎么调、多边形怎么裁、路段怎么切分、单向与限速怎么从 Overture 的"线性参考"里读出来。本章逐层拆开这三层，并给出完整的可运行示例。

---

## 5.1 Overture Maps 基础

### 5.1.1 它是什么

Overture Maps 是一个开放的全球地图数据项目，把多个数据源（OSM、微软、Meta 等）整合成统一的 schema，按类型发布为 GeoParquet。与 OSM 相比，它的优势是：

| 维度 | OSM | Overture Maps |
|------|-----|--------------|
| 数据模型 | 节点/路径/关系三元组 | 类型化的要素表 |
| 道路属性 | 标签字符串 | 结构化字段（`class`、`subtype`、`access_restrictions`） |
| 线性参考 | 无 | 有（`between` 区间） |
| 版本发布 | 持续编辑 | 每月快照（release） |
| 分发格式 | PBF | GeoParquet + GeoJSON |

对建图来说，最有价值的是"结构化字段"和"线性参考"。前者让"这条路能不能走"变成可判定规则，后者让"这条路的限速"能精确到路段的一部分。

### 5.1.2 类型清单

`data.py` 里定义了一个合法类型集合：

```python
VALID_OVERTURE_TYPES = {
    "address", "bathymetry", "building", "building_part",
    "division", "division_area", "division_boundary",
    "place", "segment", "connector", "infrastructure",
    "land", "land_cover", "land_use", "water",
}
```

最常用的六个：

| 类型 | 几何 | 典型用途 |
|------|------|---------|
| `building` | Polygon | 建筑轮廓，形态学图的输入 |
| `segment` | LineString | 道路、铁路、水运线段 |
| `connector` | Point | 路段连接点，用于切分路段 |
| `place` | Point | POI，邻近图与场所图的输入 |
| `land_use` | Polygon | 土地利用，可作为附加图层 |
| `water` | Polygon | 水体，常作为屏障 |

`load_overture_data` 用 `types=None` 时会下载全部 15 种。这个默认值在教程里不推荐使用——数据量极大，而且大多数类型你并不需要。

### 5.1.3 版本与发布

每条数据都属于某个 release（例如 `2026-11-18.0`）。Overture 只保留最近若干个月的发布，所以固定一个 release 才能复现结果。

```python
# 指定 release，可复现
data = c2g.load_overture_data(
    area=[-2.99, 53.40, -2.97, 53.41],
    types=["building"],
    release="2026-11-18.0",
)
```

合法性校验由 `_validate_overture_release` 完成，它把传入值与 `overturemaps.core.ALL_RELEASES` 比对。有个贴心的设计：`ALL_RELEASES` 从 overturemaps 1.0 起是惰性代理，首次访问会联网拉取 STAC 目录；如果网络不可达，校验降级为警告而不是报错，因为"网络不通"不应阻断一个 CLI 本来可能接受的 release。

---

### 5.1.4 segment 表的关键字段

`process_overture_segments` 之所以能做出那么多判断，靠的是 `segment` 表里的结构化字段。下面这些字段在源码里被直接引用。

| 字段 | 类型 | 作用 |
|------|------|------|
| `id` | str | 路段唯一标识，切分后加后缀 |
| `subtype` | str | 子类型，`"road"`、`"rail"`、`"water"` 等 |
| `class` | str | 道路等级，`"motorway"`、`"residential"`、`"footway"` 等 |
| `connectors` | list | 连接点列表，每项含 `connector_id` 与 `at` |
| `level_rules` | list | 层级规则，描述桥梁与隧道 |
| `access_restrictions` | list | 通行限制规则 |
| `road_flags` | list | 道路标记，如在建、废弃 |
| `speed_limits` | list | 限速规则 |

理解这些字段的结构，才能在数据异常时判断是源数据问题还是处理逻辑问题。

```python
# 看一个真实的 segment 长什么样
row = segments.iloc[0]
for col in ["id", "subtype", "class", "connectors", "level_rules",
            "access_restrictions", "road_flags", "speed_limits"]:
    print(col, "=", row.get(col))
```

### 5.1.5 线性参考是什么

线性参考（linear referencing）用一个 0 到 1 的比例值定位线段上的位置。Overture 用它表达"这条路的某一段有限速"或"某一段是桥"。

```text
线段几何:  A ──────────── B
比例:      0      0.5      1
规则:            [0.3, 0.7] 区间限速 30
```

这与"给整条线一个属性"的传统做法不同。它的好处是精度高，坏处是任何消费方都必须实现区间求交。

City2Graph 的处理方式：

| 场景 | 做法 |
|------|------|
| 切分路段 | 在连接点的 `at` 比例处切开，每段保留自己的 `split_from`/`split_to` |
| 评估规则 | 在每段中点（`(split_from + split_to) / 2`）评估 |
| 生成障碍 | 把 `between` 区间投影到分段上，取补集 |

所以 `process_overture_segments` 的输出保留了 `split_from`/`split_to`——后续任何按比例定位的操作都要用到它们。

---

## 5.2 load_overture_data 全解

### 5.2.1 函数签名

```python
def load_overture_data(
    area=None,
    place_name=None,
    types=None,
    output_dir=".",
    prefix="",
    save_to_file=True,
    return_data=True,
    release=None,
    connect_timeout=None,
    request_timeout=None,
    use_stac=True,
    **kwargs,
) -> dict[str, gpd.GeoDataFrame]:
```

### 5.2.2 参数逐条

| 参数 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `area` | list / Polygon / MultiPolygon / GeoSeries / GeoDataFrame | `None` | 兴趣区，与 `place_name` 互斥 |
| `place_name` | str | `None` | 地名，用 Nominatim 反查边界 |
| `types` | list[str] | `None` | 数据类型；`None` 表示全部，`[]` 表示不下载 |
| `output_dir` | str | `"."` | GeoJSON 输出目录 |
| `prefix` | str | `""` | 文件名前缀 |
| `save_to_file` | bool | `True` | 是否写文件 |
| `return_data` | bool | `True` | 是否返回 GeoDataFrame |
| `release` | str | `None` | 指定发布版本 |
| `connect_timeout` | float | `None` | 连接超时（秒），四舍五入到整秒 |
| `request_timeout` | float | `None` | 读取超时（秒，仅 Windows/macOS） |
| `use_stac` | bool | `True` | 是否用 STAC 目录加速 |
| `keep_outer_neighbors` | bool | `False` | 是否保留部分相交的边界路段（`**kwargs`） |

几个容易错的地方：

- `area` 与 `place_name` **必须且只能给一个**。两个都给或都不给，直接抛 `ValueError("Exactly one of 'area' or 'place_name' must be provided")`。
- `types=[]` 是合法的，返回空字典，且不执行任何下载。这是一个有用的"短路"行为。
- `keep_outer_neighbors` 藏在 `**kwargs` 里，写错名字不会报错，只会被忽略。

### 5.2.3 area 的五种形态

`_prepare_area_and_bbox` 负责把各种 `area` 归一化成"bbox 字符串 + 可选裁剪几何"。

| 输入形态 | 处理方式 | 是否精确裁剪 |
|---------|---------|------------|
| `[min_lon, min_lat, max_lon, max_lat]` | 直接拼成字符串 | 否 |
| `Polygon` / `MultiPolygon` | 取 `bounds` 作为 bbox | 是 |
| `GeoSeries` / `GeoDataFrame` | 校验全是面、`union_all`、必要时转到 WGS84 | 是 |

"是否精确裁剪"这一列很关键：

- 传 bbox 时，下载到的数据按矩形范围过滤，边界外的要素不会被裁掉。
- 传多边形时，下载后还会再执行一次空间裁剪，矩形角落的要素会被剔除。

```python
from shapely.geometry import Polygon

# bbox：矩形范围，四角多余
data_bbox = c2g.load_overture_data(
    area=[-2.99, 53.40, -2.97, 53.41], types=["building"]
)

# 多边形：精确到形状
poly = Polygon([(-2.99, 53.40), (-2.97, 53.40), (-2.97, 53.41), (-2.99, 53.41)])
data_poly = c2g.load_overture_data(area=poly, types=["building"])
```

传 GeoDataFrame 时要注意它会被转成 WGS84：

```python
# 投影坐标系下的区块可以直接传
districts = gpd.read_file("districts.gpkg").to_crs(27700)
data = c2g.load_overture_data(area=districts, types=["building"])
```

内部逻辑是：若 CRS 不是 EPSG:4326，先 `to_crs`，然后 `union_all`。若合并结果不是面或为空，抛 `ValueError`。

### 5.2.4 types 的校验

非法类型会直接报错，并列出全部非法值：

```python
try:
    c2g.load_overture_data(area=[0, 0, 1, 1], types=["buildings"])
except ValueError as e:
    print(e)   # Invalid types: ['buildings']
```

注意是 `building` 不是 `buildings`，`segment` 不是 `segments`。这类单复数错误在首次使用时非常常见。

### 5.2.5 输出文件命名

文件名规则是 `{output_dir}/{prefix}{type}.geojson`：

| 参数 | 生成文件名 |
|------|-----------|
| `output_dir="./data", prefix="liverpool_", types=["building"]` | `./data/liverpool_building.geojson` |
| `output_dir=".", prefix="", types=["segment"]` | `./segment.geojson` |

目录不存在时会自动创建（`mkdir(parents=True, exist_ok=True)`）。

### 5.2.6 两种下载模式

`save_to_file` 决定数据怎么取回来：

| 模式 | 命令 | 读取方式 |
|------|------|---------|
| `save_to_file=True` | CLI 直接写 `-o output_path` | `gpd.read_file` 读文件 |
| `save_to_file=False` | CLI 输出到 stdout | 先落到临时文件，再用 GDAL 读 |

第二种模式有一处细节值得知道：CLI 可能先输出若干行警告，然后是 GeoJSON。`_read_overture_stdout` 的做法是分块读取，找到第一个 `{` 或 `[` 的位置，从这里开始截取，写到一个干净的临时文件再读。

```python
# 不落盘，直接拿 GeoDataFrame
gdf = c2g.load_overture_data(
    area=[-2.99, 53.40, -2.97, 53.41],
    types=["building"],
    save_to_file=False,
    return_data=True,
)["building"]
```

### 5.2.7 CLI 调用链

下载最终落在一条 `subprocess.run` 上：

```python
cmd = ["overturemaps", "download", f"--bbox={bbox_str}", "-f", "geojson", f"--type={data_type}"]
if release:
    cmd.extend(["-r", release])
if connect_timeout is not None:
    cmd.extend(["--connect_timeout", str(round(connect_timeout))])
if request_timeout is not None:
    cmd.extend(["--request_timeout", str(round(request_timeout))])
if not use_stac:
    cmd.append("--no-stac")
if save_to_file:
    cmd.extend(["-o", str(output_path)])
```

三个细节：

1. 超时参数用的是**下划线**（`--connect_timeout`），不是连字符。1.0.0 修过这个 bug，此前传的是 `--connect-timeout`，CLI 不认，任何设了超时的下载都会失败。
2. 超时值被四舍五入到整秒，因为 CLI 按整数解析。
3. `--no-stac` 关闭 STAC 优化。STAC（SpatioTemporal Asset Catalog）能让 CLI 只读需要的 Parquet 分片；关掉后变成顺序扫描，更慢但更稳。

### 5.2.8 后处理

下载之后有一段后处理，只在两种情况下发生：

```python
needs_postprocessing = clip_geom is not None or data_type == "segment"
```

| 情况 | 后处理 |
|------|--------|
| 传了面状 `area` | 空间裁剪 |
| `data_type == "segment"` | 只留 LineString、展开 MultiLineString |
| 两者都有 | 先裁剪后过滤 |

对路段，裁剪不是普通的 `gpd.clip`，而是 `clip_graph`：

```python
if data_type == "segment":
    gdf = clip_graph(
        gdf, clip_gdf.geometry.iloc[0], keep_outer_neighbors=keep_outer_neighbors
    )
else:
    gdf = gpd.clip(gdf, clip_gdf)
```

为什么路段要用 `clip_graph`？因为普通裁剪会把一条跨边界的线段切成两段，端点落在边界上，拓扑被打断。`clip_graph` 保拓扑：默认只保留完全在范围内的路段，`keep_outer_neighbors=True` 时保留与边界相交的路段。

| `keep_outer_neighbors` | 结果 |
|----------------------|------|
| `False`（默认） | 只保留完全在边界内的路段，网络边缘会缺一段 |
| `True` | 保留与边界相交的路段，网络更完整，但会越界 |

选择依据：如果后续只分析范围内部，用默认值；如果要做边界处的路径搜索，用 `True`。

### 5.2.9 返回结构与错误处理

返回 `dict[str, GeoDataFrame]`，键是请求的类型名。当 `return_data=False` 时返回空字典（只写文件）。

```python
data = c2g.load_overture_data(
    place_name="Liverpool, UK",
    types=["building", "segment"],
    output_dir="./data",
    return_data=False,
)
print(data)   # {}
```

常见错误：

| 错误 | 原因 | 处理 |
|------|------|------|
| `ValueError: Exactly one of 'area' or 'place_name'...` | 两个都传或都没传 | 只传一个 |
| `ValueError: Invalid types: [...]` | 类型名拼错 | 对照 5.1.2 的表 |
| `ValueError: Invalid release: ...` | release 不在可用列表 | 用当前发布 |
| `subprocess.CalledProcessError` | CLI 执行失败 | 检查网络、CLI 是否在 PATH、bbox 是否合法 |
| `FileNotFoundError` | `overturemaps` 命令不存在 | 重装包或修 PATH |

最后一项值得展开：`load_overture_data` 依赖外部的 `overturemaps` 命令行工具，而不是纯 Python API。所以 `import city2graph` 成功不代表能下载数据。验证方式：

```bash
overturemaps --help
```

---

### 5.2.10 一次下载的过程观察

把 `subprocess.run` 的细节展开，能看到一次下载实际发生了什么。

```python
import logging
logging.basicConfig(level=logging.INFO)

data = c2g.load_overture_data(
    place_name="Liverpool, UK",
    types=["building"],
    output_dir="./data",
    prefix="liverpool_",
)
```

执行顺序：

1. 校验 `area`/`place_name` 互斥。
2. 校验 `types` 合法性。
3. 校验 `release`（若给）。
4. 调 `get_boundaries` 拿多边形（会访问 Nominatim）。
5. 由多边形算 bbox。
6. 创建输出目录。
7. 对每个类型：拼命令、执行 CLI、读文件、裁剪、过滤、写回。
8. 返回字典。

第 4 步是最容易失败的一步——它依赖外网访问 Nominatim。如果只想下载、不想每次都地理编码，可以自己缓存边界：

```python
from pathlib import Path
import geopandas as gpd

cache = Path("./data/liverpool_boundary.gpkg")
if cache.exists():
    boundary = gpd.read_file(cache)
else:
    boundary = c2g.get_boundaries("Liverpool, UK")
    boundary.to_file(cache, driver="GPKG")

data = c2g.load_overture_data(
    area=boundary.geometry.iloc[0],
    types=["building"],
)
```

### 5.2.11 裁剪的两种语义

前面提过 bbox 与多边形两种 `area` 的差别，这里展开说清楚"裁剪"到底做了什么。

**建筑、POI 等面/点要素**走 `gpd.clip`：

```python
gdf = gpd.clip(gdf, clip_gdf)
```

`gpd.clip` 的语义是"几何与裁剪框求交"。跨边界的建筑会被切成部分几何——这会破坏建筑轮廓的完整性。如果你不希望建筑被切，应该用 `intersects` 过滤而不是 `clip`：

```python
# keep whole buildings that touch the area
gdf = gdf[gdf.intersects(clip_geom)]
```

**路段**走 `clip_graph`，原因在 5.2.8 讲过：保拓扑。

| 要素类型 | 函数 | 边界处理 |
|---------|------|---------|
| 建筑 | `gpd.clip` | 切成部分多边形 |
| POI | `gpd.clip` | 点要么在内要么在外 |
| 路段 | `clip_graph` | 按 `keep_outer_neighbors` 保留或丢弃 |

这个差异会导致一个实际问题：用多边形 bbox 下载的建筑，边界处会有被切掉一角的轮廓。后续做面积统计时这些值偏小。解决办法是下载时稍微放大范围，或者下载后用 `intersects` 重新筛。

---

### 5.2.12 types 的组合策略

一次请求多个类型，还是分多次请求？两种做法的差异比想象中大。

| 策略 | 优点 | 缺点 |
|------|------|------|
| 一次传多个类型 | 只调一次函数 | 单个类型失败会中断整批 |
| 每个类型单独调用 | 失败隔离、可并行 | 要自己写循环 |
| 只下需要的类型 | 最快 | 后续想加要重下 |

默认的 `types=None`（全部 15 种）几乎从不合适。推荐的组合取决于任务：

| 任务 | 建议 types |
|------|-----------|
| 形态学分析 | `["building", "segment", "connector"]` |
| 邻近图 | `["place"]` |
| 有向路网 | `["segment", "connector"]` |
| OD 分析的空间单元 | `["division_area"]`（行政区边界） |
| 土地利用研究 | `["land_use", "building"]` |

注意 `connector` 是路段处理的必需品。只下 `segment` 不下 `connector`，`process_overture_segments` 就没法切分路段，拓扑会在交叉口处断开。

```python
# 推荐写法：显式指定
data = c2g.load_overture_data(
    place_name="Liverpool, UK",
    types=["building", "segment", "connector"],
)
```

### 5.2.13 并行下载的可行性

多个类型之间互不依赖，理论上可以并行。但要注意两个限制：

| 限制 | 说明 |
|------|------|
| CLI 并发 | 同时跑多个 `overturemaps` 进程会争抢带宽 |
| Nominatim 限流 | 若用 `place_name`，每次调用都要地理编码 |

安全的并行方式是先解析一次边界，再并行下载：

```python
from concurrent.futures import ThreadPoolExecutor
import geopandas as gpd
import city2graph as c2g

boundary = c2g.get_boundaries("Liverpool, UK")
area = boundary.geometry.iloc[0]

def download(data_type):
    return c2g.load_overture_data(
        area=area, types=[data_type], save_to_file=False
    )[data_type]

with ThreadPoolExecutor(max_workers=3) as pool:
    results = dict(zip(
        ["building", "segment", "connector"],
        pool.map(download, ["building", "segment", "connector"]),
    ))
```

三个 worker 是保守值。更多并发收益递减，且容易触发网络层的重试。

---

## 5.3 get_boundaries

### 5.3.1 作用与签名

```python
def get_boundaries(place_name: str, user_agent: str = "city2graph") -> gpd.GeoDataFrame:
```

用 Nominatim 地理编码服务查地名，返回一个带多边形几何的 GeoDataFrame。

### 5.3.2 实现细节

三个关键点：

1. **不只取第一个结果**。调用时传 `exactly_one=False`，拿回候选列表，然后挑第一个几何是 `Polygon` 或 `MultiPolygon` 的。
2. **找不到面时明确报错**。如果所有候选都只有点或线，抛 `ValueError("No polygon boundary for '...' Try an administrative region.")`。
3. **返回的 GeoDataFrame 只有一列** `place_name`。

```python
boundary = c2g.get_boundaries("Liverpool, UK")
print(boundary.crs)          # EPSG:4326
print(boundary.columns)      # ['place_name', 'geometry']
print(boundary.geometry.iloc[0].geom_type)
```

### 5.3.3 与 load_overture_data 的配合

`place_name` 参数内部就是调用 `get_boundaries`：

```python
# 这两行等价
c2g.load_overture_data(place_name="Liverpool, UK", types=["building"])
c2g.load_overture_data(area=c2g.get_boundaries("Liverpool, UK").geometry.iloc[0], types=["building"])
```

### 5.3.4 Nominatim 的使用礼仪

Nominatim 是 OSM 基金会提供的公共服务，有使用限制：

| 限制 | 建议 |
|------|------|
| 每秒最多 1 次请求 | 批量查询时加 `time.sleep(1)` |
| 必须设置 User-Agent | 默认值 `"city2graph"`，可改成自己的 |
| 不允许大规模抓取 | 需要大量地名时用官方数据或自建服务 |

```python
import time

places = ["Liverpool, UK", "Manchester, UK", "Leeds, UK"]
boundaries = {}
for name in places:
    boundaries[name] = c2g.get_boundaries(name, user_agent="my-project/1.0")
    time.sleep(1.2)
```

用默认 User-Agent 在批量脚本里是不礼貌的，建议传自己的标识。

---


### 5.3.5 地理编码的替代方案

Nominatim 好用但有局限：限流、依赖外网、结果有时不是你想要的那一级行政区。

三种替代方案：

| 方案 | 做法 | 适用 |
|------|------|------|
| 手工 bbox | 查一次坐标，写死范围 | 固定研究区 |
| 官方边界数据 | 从 GADM、Natural Earth 或地方政府开放数据取 | 需要精确行政边界 |
| Overture 的 `division_area` | 用 Overture 自己的行政区表 | 需要全球一致的边界 |

第三种最优雅——同一套数据源既给要素又给边界：

```python
divisions = c2g.load_overture_data(
    area=[-3.1, 53.3, -2.85, 53.5],
    types=["division_area"],
)["division_area"]

# 找出 Liverpool 的行政区
liverpool = divisions[divisions["name"].str.contains("Liverpool", na=False)]
```

注意 `division_area` 需要先有一个 bbox 才能下载，所以不能完全替代地理编码。它适合"已知大致范围，想拿到精确边界"的场景。

| 需求 | 推荐 |
|------|------|
| 只知道地名，要一个能用的边界 | `get_boundaries` |
| 已知范围，要精确行政边界 | `division_area` |
| 需要国界、州界 | Natural Earth |
| 需要街道级边界 | OSM 的 `admin_level` |

### 5.3.6 边界结果的稳定性

`get_boundaries` 的结果依赖 Nominatim 的当前数据，同一地名不同时间可能返回不同的边界版本。做研究时应该把边界存下来：

```python
boundary = c2g.get_boundaries("Liverpool, UK")
boundary.to_file("./data/liverpool_boundary.gpkg", driver="GPKG")
```

并在论文或报告中注明边界的获取日期与来源。这不是过度谨慎——行政边界调整会直接影响面积与人口密度等指标。

---

## 5.4 process_overture_segments 全解

### 5.4.1 函数签名

```python
def process_overture_segments(
    segments_gdf: gpd.GeoDataFrame,
    get_barriers: bool = True,
    connectors_gdf: gpd.GeoDataFrame | None = None,
    threshold: float = 1.0,
    *,
    travel_mode: str | None = None,
    get_speed: bool = False,
) -> gpd.GeoDataFrame:
```

### 5.4.2 参数表

| 参数 | 类型 | 默认 | 说明 |
|------|------|------|------|
| `segments_gdf` | GeoDataFrame | 必填 | 路段，LineString 几何 |
| `get_barriers` | bool | `True` | 是否生成 `barrier_geometry` |
| `connectors_gdf` | GeoDataFrame | `None` | 连接点，用于切分路段 |
| `threshold` | float | `1.0` | 端点聚类距离，单位同 CRS |
| `travel_mode` | str | `None` | Overture 出行模式，或 `"all"` |
| `get_speed` | bool | `False` | 是否生成 `max_speed_kph` |

### 5.4.3 处理流程

函数体按顺序做五件事：

| 步骤 | 做什么 | 触发条件 |
|------|--------|---------|
| 1 | 校验 `travel_mode` | `travel_mode` 非 `None` 且不是 `"all"` |
| 2 | 空表短路 | `segments_gdf.empty` |
| 3 | CRS 警告 | CRS 缺失或地理坐标系 |
| 4 | 在连接点处切分 | `connectors_gdf` 非空 |
| 5 | 端点聚类 | 同上 |
| 6 | 评估通行规则 | `travel_mode` 或 `get_speed` |
| 7 | 计算长度 | 总是 |
| 8 | 生成障碍几何 | `get_barriers=True` |

第 3 步的警告值得注意：

```text
Segments GeoDataFrame has no CRS or is in a geographic CRS.
Projected CRS is recommended for accurate length calculation and processing.
```

因为长度与聚类阈值都以 CRS 单位计，经纬度下 `threshold=1.0` 表示 1 度（约 100 公里），显然不对。

### 5.4.4 在连接点处切分

Overture 的 `segment` 自带 `connectors` 字段，记录这条线上有哪些连接点及其位置（0 到 1 的线性参考值）。

切分逻辑：

1. 解析 `connectors` 字段（可能是列表、JSON 字符串、Python 字面量字符串）。
2. 只保留 `connector_id` 在 `connectors_gdf` 里的记录。
3. 取 `at` 位置，限定在 `[0, 1]`。
4. 每段的区间是 `[0, p1], [p1, p2], ..., [pn, 1]`。
5. 用 `substring(geometry, start, end, normalized=True)` 切出每段。

切分后：

| 列 | 含义 |
|----|------|
| `split_from` | 这段在原线上的起点比例 |
| `split_to` | 终点比例 |
| `id` | 变成 `{原id}_{段号}` |

没有被切分的行，`split_from` / `split_to` 是 `NaN`。

```python
processed = c2g.process_overture_segments(
    segments_gdf=segments,
    connectors_gdf=connectors,
    get_barriers=False,
)
print(len(segments), "->", len(processed))
print(processed[["id", "split_from", "split_to"]].head())
```

为什么要在连接点切分？因为图论的节点必须落在路段端点上。一条横跨多个交叉口的长路段如果不切，整条线只能算一条边，交叉口的拓扑就丢了。

### 5.4.5 端点聚类

切分之后，相邻路段的端点理论上应该重合，实际常有一点点偏差（几厘米到几米）。`_cluster_segment_endpoints` 用网格分箱把它们吸到一起：

1. 把每个端点按 `threshold` 取整分箱：`bin = round(coord / threshold)`。
2. 同一箱内的端点取均值。
3. 把线段的首尾坐标替换成均值。

```python
# threshold 单位与 CRS 一致；米制 CRS 下 1.0 表示 1 米
processed = c2g.process_overture_segments(
    segments_gdf=segments_projected,
    connectors_gdf=connectors_projected,
    threshold=1.0,
)
```

注意聚类只在传了 `connectors_gdf` 时执行。不传就不做端点吸附，这可能让后续建图出现"看似相连实际断开"的问题。

### 5.4.6 barrier_geometry 与 level_rules

这是 Overture 数据里最不直观的一部分。`level_rules` 描述路段的"层级"关系：桥梁、隧道、高架。做地块镶嵌时，桥和隧道不应该把地面切开。

生成规则：

| `level_rules` 内容 | 结果 |
|-------------------|------|
| 空 | `barrier_geometry` = 原几何 |
| 有规则但 `between` 为 `None` | `barrier_geometry` = `None`（整段不可通行） |
| 有规则且有 `between` 区间 | 只保留区间外的部分 |

第二种情况对应"整段都是桥/隧道"，所以整段不参与地块划分。第三种情况生成的是 `MultiLineString`（被区间切开的几段）。

```python
road_segments = segments[segments["subtype"] == "road"].copy()
processed = c2g.process_overture_segments(
    segments_gdf=road_segments,
    connectors_gdf=connectors,
    get_barriers=True,
)

print(processed["barrier_geometry"].geom_type.value_counts(dropna=False))
```

官方示例给出的 Liverpool 结果是：

```text
LineString      72628
None              620
MultiLineString   221
```

`None` 那 620 行是整段桥或隧道；`MultiLineString` 的 221 行是部分高架。

### 5.4.7 单向道路判定

传 `travel_mode` 后，函数会评估 Overture 的 `access_restrictions` 与 `road_flags`，输出 `oneway` 列：

| 值 | 含义 |
|----|------|
| `"both"` | 双向可通行 |
| `"forward"` | 只允许沿几何方向 |
| `"backward"` | 只允许逆几何方向 |
| `Nan` | 两个方向都不通，行被删除 |

判定的核心是"路类默认值 + 规则覆盖"：

1. 从 `_ROAD_CLASS_DEFAULT_ACCESS` 取该 `class` 的默认可通行模式集合。
2. 依次应用匹配的 `access_restrictions` 规则，最后一条匹配的生效。
3. 把 `is_under_construction`、`is_abandoned` 当作关闭规则。
4. 对 `forward` 与 `backward` 分别判定，组合出 `oneway`。

几个细节：

| 细节 | 行为 |
|------|------|
| 规则评估位置 | 每段的中点 |
| 时间条件规则 | 忽略 |
| 车辆尺寸条件规则 | 忽略 |
| 私人类规则（`as_private`） | 视为关闭 |
| `subtype != "road"` | 直接返回 `None`（被删除） |

最后一条解释了为什么传 `travel_mode` 后行数会减少：铁路、水运都被剔除了。

```python
car = c2g.process_overture_segments(
    segments_gdf=segments,
    connectors_gdf=connectors,
    travel_mode="car",
    get_speed=True,
    get_barriers=False,
)
print(car["oneway"].value_counts())
```

### 5.4.8 限速提取

`get_speed=True` 时，从 `speed_limits` 提取 `max_speed_kph`：

| 规则 | 说明 |
|------|------|
| 单位 | 支持 `km/h` 与 `mph`，后者乘 1.609344 |
| 方向 | 分别评估，取较低值 |
| 缺失 | 填 `NaN` |
| 非法值 | 跳过（负数、非有限值） |
| 组合模式 | 与 `travel_mode` 配合，只评估可通行的方向 |

输出的 `max_speed_kph` 是 `float64`。

官方示例里利物浦的结果是：

```text
Posted speed limits: 19,383 / 45,793
Top posted speeds (km/h): {32.2: 10723, 48.3: 6896, 64.4: 1370, ...}
```

32.2、48.3、64.4 正好对应英国的 20、30、40 mph。这个换算关系可以当作一次"限速提取是否正确"的快速验证。

### 5.4.9 输出列汇总

| 列 | 何时出现 | 类型 | 含义 |
|----|---------|------|------|
| `split_from` | 有切分时 | float | 起点比例 |
| `split_to` | 有切分时 | float | 终点比例 |
| `length` | 总是 | float | 几何长度（CRS 单位） |
| `barrier_geometry` | `get_barriers=True` | geometry | 可通行部分的几何 |
| `oneway` | `travel_mode` 非空 | object | 通行方向 |
| `max_speed_kph` | `get_speed=True` | float64 | 限速（km/h） |

其余列（`id`、`class`、`subtype`、`connectors`、`level_rules`、`access_restrictions`、`road_flags`、`speed_limits`）原样保留。

---

### 5.4.10 道路等级的默认可通行性

`_ROAD_CLASS_DEFAULT_ACCESS` 定义了每类道路默认允许哪些出行模式：

| 道路等级 | 默认允许 |
|---------|---------|
| `motorway` | 机动车相关模式（vehicle 及其子类） |
| `pedestrian` | `foot`、`emergency` |
| `footway` | `foot` |
| `steps` | `foot` |
| `bridleway` | `foot` |
| `cycleway` | `bicycle` |
| `path` | `foot`、`bicycle` |
| `track` | `foot`、`bicycle` |
| 其他（未列出） | 所有模式 |

"其他"包括 `residential`、`service`、`tertiary` 等常见等级，它们对任何模式都开放，再靠 `access_restrictions` 收紧。

出行模式之间存在继承关系：

```text
vehicle
├─ motor_vehicle
│   ├─ car
│   ├─ motorcycle
│   ├─ bus
│   ├─ truck ── hgv
│   ├─ hov
│   └─ emergency
└─ bicycle

foot（独立）
```

继承的含义：规则声明适用于 `vehicle` 时，对 `car` 也生效。源码用 `_MODE_ANCESTORS` 表达这张表：

```python
_MODE_ANCESTORS["car"]   # frozenset({"car", "motor_vehicle", "vehicle"})
_MODE_ANCESTORS["hgv"]   # frozenset({"hgv", "truck", "motor_vehicle", "vehicle"})
```

查规则时判断"规则的 mode 集合是否与目标的祖先集合有交集"。这个设计让规则可以写得宽泛（`vehicle`）或具体（`hgv`），而使用者只指定一个模式。

### 5.4.11 travel_mode 选择指南

| 目标 | `travel_mode` | 预期结果 |
|------|--------------|---------|
| 驾车路径规划 | `"car"` | 保留机动车可走的路，剔除步行道 |
| 骑行路径规划 | `"bicycle"` | 保留自行车道、小路、普通道路 |
| 步行可达性 | `"foot"` | 保留人行道、楼梯、步行街 |
| 卡车物流 | `"truck"` 或 `"hgv"` | 更严格，会剔除限重路段 |
| 只想要"是否道路" | `"all"` | 只留 `subtype == "road"`，不评估模式规则 |
| 形态学镶嵌 | `None` | 保留全部物理路段 |

最后一行是最容易搞错的地方：**形态学必须传 `None`**。传了 `"car"` 会把步行道过滤掉，围合就不再完整。

```python
# 形态学：不传 travel_mode
roads_for_tessellation = c2g.process_overture_segments(
    segments_gdf=segments[segments["subtype"] == "road"].copy(),
    connectors_gdf=connectors,
    get_barriers=True,
)

# 车行网络：传 travel_mode
roads_for_routing = c2g.process_overture_segments(
    segments_gdf=segments,
    connectors_gdf=connectors,
    travel_mode="car",
    get_speed=True,
    get_barriers=False,
)
```

同一份原始数据跑两次，产出两份不同的路段表，分别喂给两条下游链路。这是本章最重要的工作模式。

---
### 5.4.12 规则匹配的判定条件

`_rule_matches` 决定一条 Overture 规则是否适用于当前位置与模式。它检查六个条件，全部满足才算匹配。

| 条件 | 说明 |
|------|------|
| `between` 覆盖位置 | 规则区间包含当前比例值 |
| 无 `during` | 时间条件规则被跳过 |
| 无 `vehicle` | 车辆尺寸条件规则被跳过 |
| 无 `using` | 使用目的条件规则被跳过 |
| `recognized` 匹配 | 私人类规则默认不匹配，除非显式允许 |
| `heading` 匹配 | 规则声明的方向与当前评估方向一致 |
| `mode` 匹配 | 规则的模式集合与目标模式的祖先集合有交集 |

七条里第 2 到第 4 条是"忽略复杂规则"的策略。Overture 的规则系统支持时间、车重、轴数等条件，City2Graph 选择只处理无条件规则，理由是：

1. 这些条件需要额外的上下文（当前时间、车辆参数），库无法知道；
2. 忽略它们只会让判定偏保守（更多路段被判可通行），不会误删有效路段。

第 5 条有个细节：`recognized` 含 `as_private` 时，允许类规则被视为关闭。语义是"这条路只对特定用户开放"，对公众而言不可通行。

第 7 条的例外：

```python
# foot 模式在 car 道路上不受 heading 限制
car_road = "car" in _ROAD_CLASS_DEFAULT_ACCESS.get(road_class, _ALL_MODES)
mode_matches = not (travel_mode == "foot" and rule_heading and car_road)
```

这对应现实：行人可以沿单行道双向行走。如果严格按 `heading` 判定，步行网络会被单行道切断。

### 5.4.13 规则评估位置的取舍

规则在中点评估，而不是逐点或整段评估。

| 方案 | 优点 | 缺点 |
|------|------|------|
| 整段一个值 | 简单 | 忽略了分段规则 |
| 中点评估 | 兼顾精度与成本 | 极短路段可能判断偏差 |
| 逐点评估 | 最精确 | 计算量大，且输出无法用一列表达 |

中点评估的前提是"路段已被连接点切分"，所以切分是必要前置。如果一条 5 公里的路中间有 20 个连接点，切分后每段约 250 米，中点评估的误差就很小。

这也解释了为什么必须先传 `connectors_gdf` 再评估规则：不切分的话，整条路的规则只能取一个代表值。

---

## 5.5 完整实战

### 5.5.1 下载三件套

```python
import geopandas as gpd
import city2graph as c2g

c2g.load_overture_data(
    place_name="Liverpool, UK",
    types=["segment", "building", "connector"],
    output_dir="./data/overturemaps",
    prefix="liverpool_",
    save_to_file=True,
    return_data=False,
)

buildings = gpd.read_file("./data/overturemaps/liverpool_building.geojson").to_crs(27700)
segments = gpd.read_file("./data/overturemaps/liverpool_segment.geojson").to_crs(27700)
connectors = gpd.read_file("./data/overturemaps/liverpool_connector.geojson").to_crs(27700)

print(f"建筑 {len(buildings):,}")
print(f"路段 {len(segments):,}")
print(f"连接点 {len(connectors):,}")
```

官方示例给出的规模参考：

```text
Buildings:  141,177
Segments:   41,865
Connectors: 54,842
Subtypes:   {'road': 41489, 'rail': 372, 'water': 4}
```

### 5.5.2 按用途分两条路

同一份路段数据，下游有两种用法，参数不同：

| 用途 | `travel_mode` | `get_barriers` | 输出 |
|------|--------------|---------------|------|
| 有向车行路网 | `"car"` | `False` | `oneway` + `max_speed_kph` |
| 形态学镶嵌 | `None` | `True` | `barrier_geometry` |

为什么形态学不传 `travel_mode`？官方 FAQ 解释得很清楚：围合镶嵌需要**每一条物理路段**作为空间划分，桥和隧道通过 `barrier_geometry` 排除。传了 `travel_mode` 会过滤掉步行道，地块划分就不完整了。

```python
# 路线一：有向车行网络
car_segments = c2g.process_overture_segments(
    segments_gdf=segments,
    connectors_gdf=connectors,
    travel_mode="car",
    get_speed=True,
    get_barriers=False,
)

# 路线二：形态学镶嵌
road_segments = segments[segments["subtype"] == "road"].copy()
processed_roads = c2g.process_overture_segments(
    segments_gdf=road_segments,
    connectors_gdf=connectors,
    get_barriers=True,
)
```

### 5.5.3 接有向路网

```python
car_nodes, car_edges = c2g.segments_to_graph(
    car_segments,
    directed=True,
    oneway_col="oneway",
)

car_edges["travel_time_sec"] = car_edges["length"] / (
    car_edges["max_speed_kph"].fillna(50.0) / 3.6
)

print(f"节点 {len(car_nodes):,} 边 {len(car_edges):,}")
print(car_edges["reversed"].value_counts())
```

官方示例的结果：

```text
Directed car graph: 39,561 nodes, 83,410 edges
Reversed edge counts: {False: 45769, True: 37641}
```

`reversed` 为 `True` 表示这条有向边与原始几何方向相反。

### 5.5.4 强连通过滤

```python
strong_nodes, strong_edges = c2g.remove_isolated_components(
    (car_nodes, car_edges),
    directed=True,
    connectivity="strong",
)
print(f"强连通后：{len(strong_nodes):,} 节点 {len(strong_edges):,} 边")
```

官方示例里，从弱连通到强连通会再删掉约 279 个节点、374 条边——它们是从边界进来的单向"陷阱"路段。

### 5.5.5 接形态学图

```python
from shapely import Point

center = gpd.GeoSeries([Point(-2.9879004, 53.4062724)], crs="EPSG:4326").to_crs(27700)
study_area = center.buffer(1000).iloc[0]

local_buildings = buildings[buildings.intersects(study_area)].copy()
local_roads = processed_roads[processed_roads.intersects(study_area)].copy()

morpho_nodes, morpho_edges = c2g.morphological_graph(
    buildings_gdf=local_buildings,
    segments_gdf=local_roads,
    center_point=center,
    distance=500,
    clipping_buffer=300,
    primary_barrier_col="barrier_geometry",
    contiguity="queen",
    keep_buildings=True,
    keep_segments=True,
)

for key, gdf in morpho_nodes.items():
    print(key, len(gdf))
for key, gdf in morpho_edges.items():
    print(key, len(gdf))
```

官方示例的输出：

```text
Place spaces:    935
Movement spaces: 1,026
  ('place', 'touched_to', 'place'): 623
  ('movement', 'connected_to', 'movement'): 2,074
  ('place', 'faced_to', 'movement'): 3,992
```

注意节点表的几何是中心点，完整几何保存在其他列：

| 节点类型 | 主几何 | 完整几何列 |
|---------|-------|-----------|
| `place` | 地块中心点 | `tessellation_geometry`、`building_geometry` |
| `movement` | 路段中心点 | `segment_geometry` |

---

### 5.5.6 官方示例的完整解读

官方形态学教程给出的数字值得逐个解释，它们是"这条流水线是否正常"的对照基准。

**第一组：原始数据规模。**

```text
Buildings:  141,177
Segments:   41,865
Connectors: 54,842
Subtypes:   {'road': 41489, 'rail': 372, 'water': 4}
```

路段里 99% 是道路，铁路与水运只占极小部分。这个比例在大多数城市成立。如果你的数据里 `rail` 占比异常高，可能是 bbox 覆盖到了铁路枢纽。

**第二组：车行网络。**

```text
Passable car segments: 45,793
Oneway breakdown: {'both': 37632, 'forward': 8145, 'backward': 16}
Posted speed limits: 19,383 / 45,793
```

值得注意的有两点：

1. `backward` 只有 16 条。Overture 的 `backward` 表示"只能逆几何方向走"，这种路段在现实中很少（几何方向通常与通行方向一致）。
2. 只有 42% 的路段有发布限速。这是英国数据的典型比例——大量小路没有限速标志。

**第三组：有向图。**

```text
Directed car graph: 39,561 nodes, 83,410 edges
Reversed edge counts: {False: 45769, True: 37641}
```

边数 83410 约等于路段数的 1.8 倍，符合"大部分双向 + 少量单向"的预期。

**第四组：连通性。**

```text
Raw directed graph:          39,561 nodes, 83,410 edges
Weakly connected component:  38,696 nodes, 82,200 edges
Strongly connected component:38,417 nodes, 81,826 edges
```

从弱连通到强连通又少了 279 个节点。这些节点是"能进不能出"或"能出不能进"的路段，通常出现在研究区边界：一条单行道进来，想出去必须走到区外。

这解释了为什么做路径分析前要先取强连通分量——否则最短路可能返回"无路径"，而实际上只是数据被裁断了。

### 5.5.7 形态学结果的规模感

```text
Place spaces:    935
Movement spaces: 1,026
  ('place', 'touched_to', 'place'): 623
  ('movement', 'connected_to', 'movement'): 2,074
  ('place', 'faced_to', 'movement'): 3,992
```

这组数字里有个值得注意的比例：`faced_to` 边有 3992 条，而 place 节点只有 935 个。平均每个地块临接约 4.3 条街段。这个数量级是合理的——市中心地块通常四面都是街。

`touched_to` 边只有 623 条，少于 place 节点数 935。原因是很多地块只通过街道相连，彼此并不直接相邻。

这些比例可以用来判断参数是否合理：如果 `touched_to` 边数远大于 place 数，可能 `contiguity` 设错了；如果 `faced_to` 只有个位数，可能 `extent_buffer` 太小。

---

### 5.5.8 结果导出与复用

处理完的路段表值得存下来，避免每次重跑。

```python
processed.to_parquet("./data/car_segments.parquet")
car_nodes.to_parquet("./data/car_nodes.parquet")
car_edges.to_parquet("./data/car_edges.parquet")
```

为什么用 Parquet 而不是 GeoJSON：

| 维度 | GeoJSON | GeoParquet |
|------|---------|-----------|
| 体积 | 大（文本） | 小（列式压缩） |
| 读取速度 | 慢 | 快 |
| 类型保持 | 部分（嵌套结构会变字符串） | 好 |
| 索引 | 会丢 | 可保留 |

最后一条对图对尤其重要。`.geojson` 不保留 MultiIndex，读回来边表就退化成了普通表。

```python
# 读回后检查索引
edges_back = gpd.read_parquet("./data/car_edges.parquet")
print(edges_back.index.nlevels)
```

如果层级数不对，需要显式重建索引——具体做法见 4.7.7 节。

### 5.5.9 一份脚本的组织方式

把本章流程写成脚本时，建议按下面的结构组织：

```text
scripts/
├── 01_download.py       # 下载原始 GeoJSON
├── 02_process.py        # process_overture_segments
├── 03_graphs.py         # segments_to_graph / morphological_graph
└── 04_analyze.py        # 分析
```

每个脚本独立可跑，中间结果落到 `data/` 或 `output/`。这样调试时不必每次从下载开始——一次下载可能要几分钟。

```python
# 01_download.py 的结构
from pathlib import Path
import city2graph as c2g

OUT = Path("./data/overturemaps")
OUT.mkdir(parents=True, exist_ok=True)

TYPES = ["building", "segment", "connector"]
if not (OUT / "liverpool_building.geojson").exists():
    c2g.load_overture_data(
        place_name="Liverpool, UK",
        types=TYPES,
        output_dir=str(OUT),
        prefix="liverpool_",
    )
```

这种"存在即跳过"的写法在探索阶段非常实用，代价是数据更新时要手动删文件。

---

## 5.6 性能与缓存

### 5.6.1 下载耗时

| 数据规模 | 下载 + 解析耗时（约） |
|---------|-------------------|
| 小城市中心（1 km²，仅建筑） | 10–30 秒 |
| 中等城市（全部建筑 + 路段） | 2–10 分钟 |
| 大城市（伦敦级） | 30 分钟以上 |

耗时的主要部分是 CLI 从 S3 读 Parquet 分片与网络传输。

### 5.6.2 缓存策略

`load_overture_data` 本身不缓存。重复调用会重新下载。三种缓存做法：

| 做法 | 优点 | 缺点 |
|------|------|------|
| `save_to_file=True` + 手动判断文件是否存在 | 简单 | 需自己管版本 |
| 用 `release` 固定版本，文件按版本分目录 | 可复现 | 目录会涨 |
| 转成 GeoParquet 存本地 | 读得快、体积小 | 需要额外转换 |

```python
from pathlib import Path

path = Path("./data/overturemaps/liverpool_building.geojson")
if not path.exists():
    c2g.load_overture_data(
        place_name="Liverpool, UK",
        types=["building"],
        output_dir=str(path.parent),
        prefix="liverpool_",
    )
buildings = gpd.read_file(path)
```

### 5.6.3 STAC 优化

`use_stac=True`（默认）让 CLI 通过 STAC 目录定位需要的 Parquet 分片，只读必要部分。关闭后变成顺序扫描。

| 设置 | 速度 | 稳定性 |
|------|------|--------|
| `use_stac=True` | 快 | 依赖 STAC 目录可访问 |
| `use_stac=False` | 慢 | 更稳 |

只有在 STAC 目录出问题时才需要关闭。

### 5.6.4 减小下载量的技巧

| 技巧 | 效果 |
|------|------|
| 只请求需要的类型 | 最大 |
| 用多边形而非 bbox | 边缘要素少 |
| 先裁小范围再合并 | 适合网格化处理 |
| 用 `types=[]` 短路 | 只验证参数 |

---

### 5.6.5 网格化下载

研究范围很大时，一次下载会内存爆掉或超时。做法是把范围切成网格，逐块下载、逐块处理。

```python
import geopandas as gpd
from shapely.geometry import box
import city2graph as c2g

# 以利物浦为中心，切 3x3 网格
minx, miny, maxx, maxy = -3.05, 53.35, -2.90, 53.45
n = 3
dx = (maxx - minx) / n
dy = (maxy - miny) / n

tiles = []
for i in range(n):
    for j in range(n):
        tiles.append(box(minx + i * dx, miny + j * dy,
                         minx + (i + 1) * dx, miny + (j + 1) * dy))

for idx, tile in enumerate(tiles):
    c2g.load_overture_data(
        area=tile,
        types=["building"],
        output_dir=f"./data/tiles/{idx:02d}",
        prefix="building_",
        save_to_file=True,
        return_data=False,
    )
```

切网格时有两个坑：

| 坑 | 后果 | 处理 |
|----|------|------|
| 格子边界正好切到建筑 | 建筑被切成两半 | 扩大格子范围或按 `intersects` 去重 |
| 相邻格子重复下载 | 数据重复 | 用要素 ID 去重 |

去重很简单：

```python
import glob
import pandas as pd

frames = [gpd.read_file(f) for f in glob.glob("./data/tiles/*/building_*.geojson")]
merged = pd.concat(frames, ignore_index=True).drop_duplicates(subset="id")
merged = gpd.GeoDataFrame(merged, geometry="geometry", crs="EPSG:4326")
```

如果只是统计面积或建图，重复的要素会造成双倍计数，比切成两半更危险——后者至少还能看出异常。

### 5.6.6 数据质量抽查

下载完先做三件事：

```python
# 1) 几何是否都有效
print(buildings.geometry.is_valid.value_counts())

# 2) 是否有空几何
print(buildings.geometry.is_empty.sum())

# 3) CRS 是否正确
print(buildings.crs)
```

如果无效几何占比超过 1%，建议先 `make_valid` 再进入建图：

```python
buildings["geometry"] = buildings.geometry.make_valid()
```

注意 `make_valid` 可能把多边形变成 GeometryCollection，需要再过滤：

```python
buildings = buildings[buildings.geometry.geom_type.isin(["Polygon", "MultiPolygon"])].copy()
```

这两步是数据清洗的标准动作，第 08 章的形态学模块内部也会做一次类似修复，但提前做能减少警告噪音。

---

### 5.6.7 内存管理

大城市的 Overture 数据很容易吃掉几十 GB 内存。几个控制手段：

| 手段 | 效果 |
|------|------|
| 分类型下载与处理 | 峰值内存按类型分摊 |
| 只保留需要的列 | 减少 30%–70% |
| 用 GeoParquet 代替 GeoJSON | 读写更快、更省内存 |
| 分块处理 | 峰值与块大小相关 |
| 及时 `del` 中间变量 + `gc.collect()` | 回收大对象 |

```python
import gc

buildings = gpd.read_parquet("./data/buildings.parquet")
# ... 处理 ...
del buildings
gc.collect()
```

只保留需要的列：

```python
KEEP = ["id", "geometry", "class", "subtype", "connectors", "level_rules"]
segments = segments[KEEP].copy()
```

注意 pandas 的 `copy()` 会真的复制数据。如果只是视图，用 `.loc` 切片可能更省，但后续修改会触发 `SettingWithCopyWarning`。权衡之后，建议在大数据上先筛列再操作，不要依赖视图。

### 5.6.8 下载失败的重试

网络不稳时，CLI 调用可能失败。库本身不做重试，需要自己包一层：

```python
import time

def download_with_retry(area, types, retries=3, wait=5):
    last = None
    for attempt in range(retries):
        try:
            return c2g.load_overture_data(area=area, types=types)
        except Exception as exc:
            last = exc
            print(f"第 {attempt + 1} 次失败: {exc}")
            time.sleep(wait * (attempt + 1))
    raise RuntimeError("多次重试后仍失败") from last
```

退避策略用 `wait * (attempt + 1)` 而不是固定间隔，能减轻对服务端的压力。

---

## 5.7 常见问题

| 问题 | 原因 | 处理 |
|------|------|------|
| `overturemaps: command not found` | CLI 不在 PATH | 重装包、检查 Scripts 目录 |
| 下载极慢 | 网络或 bbox 太大 | 缩小范围、检查代理 |
| `CalledProcessError` | bbox 非法或 release 不存在 | 打印命令手动执行看报错 |
| 路段没被切分 | 没传 `connectors_gdf` | 补上连接点 |
| 图断开成多块 | 端点未聚类 | 传 `threshold` 并检查 CRS |
| `barrier_geometry` 大量 `None` | 桥梁隧道多 | 正常现象 |
| `oneway` 大量 `NaN` 行消失 | `travel_mode` 过滤了非道路 | 正常现象 |
| 限速全是 `NaN` | 该地区无发布限速 | 用默认速度兜底 |
| 坐标数值极大 | 用了 4326 | `to_crs` 到米制 |

---

### 5.7.1 常见异常的处理顺序

遇到报错时按下面顺序排查，比乱试快。

```text
1) overturemaps --help 能跑吗？
   ├─ 不能 → 环境问题，见第 02 章
   └─ 能 → 继续
2) 命令里 bbox 合法吗？
   ├─ 经度 -180..180，纬度 -90..90
   └─ min < max
3) release 存在吗？
   ├─ 不传就用默认
   └─ 传了要能在 ALL_RELEASES 里找到
4) 网络通吗？
   ├─ curl https://overturemaps-us-west-2.s3.amazonaws.com
   └─ 公司代理？
5) 磁盘满了吗？
   └─ GeoJSON 很占空间
```

### 5.7.2 与 OSMnx 的对照

如果你熟悉 OSMnx，这张表能加速迁移。

| OSMnx | City2Graph | 说明 |
|-------|-----------|------|
| `ox.graph_from_place` | `load_overture_data(types=["segment", "connector"])` | Overture 需要自己处理拓扑 |
| `ox.geometries_from_place` | `load_overture_data(types=["building"])` | 建筑 |
| `ox.project_graph` | `gdf.to_crs` | GeoDataFrame 直接投影 |
| `ox.graph_to_gdfs` | `nx_to_gdf` | 反向操作 |
| `ox.simplify_graph` | 无直接对应 | City2Graph 不简化拓扑 |
| `ox.basic_stats` | 自行计算 | 或用 rustworkx |

最大的差异是：OSMnx 直接给你一张拓扑完整的图，Overture 给你的是几何数据，拓扑要自己建。`process_overture_segments` 与 `segments_to_graph` 就是在补这一步。

这也解释了 1.4.3 节的说法：两者互补，不替代。

### 5.7.3 什么时候不该用 Overture

| 场景 | 更适合的数据源 |
|------|--------------|
| 需要非常新（当天）的道路变化 | OSM 实时数据 |
| 需要道路的车道数、转向限制 | OSM 标签更完整 |
| 需要建筑高度与层数 | OSM 或地方数据 |
| 需要行政区划 | 官方边界数据 |
| 需要历史版本 | Overture 只保留近期 release |

Overture 的强项是"统一的 schema + 结构化的通行规则"，弱项是"属性深度"。做形态学与可达性分析足够，做精细交通仿真可能需要更细的数据。

---

### 5.7.4 与后续章节的衔接

本章产出三样东西，它们分别进入不同的下游章节：

| 产物 | 下游章节 | 用途 |
|------|---------|------|
| `buildings`（建筑面） | 第 08 章 | 形态学图的 place 节点来源 |
| `processed_roads`（带 barrier） | 第 08 章 | 形态学镶嵌的空间划分 |
| `car_segments`（带 oneway/speed） | 第 10 章 | 有向路网建图 |
| `car_nodes` / `car_edges` | 第 23 章 | 网络距离与等时圈 |
| `connectors` | 第 10 章 | 路口节点的来源 |

一个常见的疑问是"为什么第 08 章还要再传一次 `buildings`，不能直接用 `processed_roads` 吗"。答案是两者角色不同：建筑是"要围合的对象"，路段是"围合的边界"。缺了建筑就没有 place 节点，缺了路段就没有围合边界。

### 5.7.5 数据版本记录

研究项目里建议记录四样东西：

| 记录项 | 示例 | 为什么 |
|--------|------|--------|
| Overture release | `2026-11-18.0` | 数据会变 |
| 下载日期 | `2026-12-06` | release 可能下架 |
| 处理参数 | `travel_mode="car", threshold=1.0` | 结果依赖参数 |
| 脚本版本 | git commit hash | 代码会改 |

最简单的做法是下载后在 `data/` 目录写一个 `manifest.json`：

```python
import json
from datetime import date
from pathlib import Path

manifest = {
    "release": "2026-11-18.0",
    "downloaded": str(date.today()),
    "place": "Liverpool, UK",
    "types": ["building", "segment", "connector"],
    "params": {"travel_mode": "car", "threshold": 1.0},
}
Path("./data/manifest.json").write_text(
    json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8"
)
```

半年后回来看，这份文件能省掉大量"当时用的哪版数据"的猜测。

---

### 5.7.6 本章的最小可用流程

如果只想记住一套能跑通的操作，按下面六步走：

| 步骤 | 代码 | 说明 |
|------|------|------|
| 1 | `get_boundaries("Liverpool, UK")` | 拿到研究区 |
| 2 | `load_overture_data(types=["building", "segment", "connector"])` | 下载三件套 |
| 3 | `to_crs(27700)` | 投影到米制 |
| 4 | `process_overture_segments(connectors_gdf=...)` | 切分、聚类、障碍 |
| 5 | `segments_to_graph(...)` 或 `morphological_graph(...)` | 建图 |
| 6 | `gdf_to_nx(...)` 或 `gdf_to_pyg(...)` | 转换 |

六步之外的参数都属调优。先把六步跑通，再逐步加上 `travel_mode`、`get_speed`、`keep_outer_neighbors` 这些选项，是更稳的学习顺序。

---

## 5.8 本章小结

- Overture Maps 的价值在于结构化字段与线性参考，这让通行规则与限速可以按区间精确判定。
- `load_overture_data` 的四个关键参数是 `area`/`place_name`（互斥）、`types`、`release`、`save_to_file`。
- 传 bbox 只按矩形过滤，传多边形才会精确裁剪；路段裁剪走 `clip_graph` 保拓扑。
- `get_boundaries` 用 Nominatim，注意请求频率与 User-Agent。
- `process_overture_segments` 做五件事：切分、聚类、通行规则、长度、障碍几何。
- `travel_mode` 与 `get_barriers` 代表两条下游路线：有向路网与形态学镶嵌，参数不能混。
- `oneway` 三种取值加 `None`（删除），`max_speed_kph` 支持 mph 换算。
- 只下需要的类型，`connector` 是路段切分的必需品，不能漏。
- 处理结果建议存 Parquet 而不是 GeoJSON，后者会丢 MultiIndex。
- 研究项目要记录 release、下载日期、处理参数与代码版本，否则结果无法复现。
- 本章产出直接进入第 08 章（形态学）与第 10 章（街道网络），是全书的数据源头。
- Overture 的 `segment` 与 OSM 的 way 最大区别是线性参考：属性挂在 0 到 1 的区间上，所以处理时必须先切分、再评估。
- 规则匹配会忽略时间、车辆尺寸、使用目的等条件规则，这是有意的简化；它让判定偏保守，不会误删有效路段。
- 步行模式在机动车道上不受方向限制，这是 `_rule_matches` 里唯一的模式特例，对应现实中的人行双向。
- 下载与处理都不做缓存，重复运行的成本要自己用文件存在性判断或 Parquet 落盘来规避。
- 与 OSMnx 的分工要记牢：OSMnx 直接产出拓扑完整的图，Overture 只给几何与结构化属性，拓扑必须由 `process_overture_segments` 与 `segments_to_graph` 自己建。
- 本章所有参数都有默认值，但默认值不等于正确值；`travel_mode`、`get_barriers`、`threshold` 三个必须按下游用途显式选择。
- 数据规模超过单机内存时，分网格下载、分类型处理、只留必要列是三条最有效的减压手段。

---

## 5.9 延伸阅读

- 下一章：[第06章 图转换与NetworkX互操作](https://znlgis.github.io/gis/tutorial/city2graph/第06章-图转换与NetworkX互操作/)，讲怎么把本章产出的图对接 NetworkX。
- 官方数据模块文档：[Data API](https://city2graph.net/latest/api/data.html)
- 官方形态学教程：[Morphological Graphs from Overture Maps & OpenStreetMap](https://city2graph.net/latest/examples/morphological_graph_from_overturemaps.html)
- Overture schema：[docs.overturemaps.org/schema](https://docs.overturemaps.org/schema/)
- 上一章：[第04章 数据模型与GeoDataFrame契约](https://znlgis.github.io/gis/tutorial/city2graph/第04章-数据模型与GeoDataFrame契约/)

---

<div class="chapter-nav">
  <a href="https://znlgis.github.io/gis/tutorial/city2graph/第04章-数据模型与GeoDataFrame契约/" class="chapter-nav__prev">← 上一章</a>
  <a href="https://znlgis.github.io/gis/tutorial/city2graph/" class="chapter-nav__dir">目录</a>
  <a href="https://znlgis.github.io/gis/tutorial/city2graph/第06章-图转换与NetworkX互操作/" class="chapter-nav__next">下一章 →</a>
</div>
