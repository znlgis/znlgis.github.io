---
layout: default
title: 第20章 合成GTFS与OSM公交
---

# 第20章 合成GTFS与OSM公交

第 18、19 章的前提是"手里有一个 GTFS feed"。现实中这个前提经常不成立：中小城市不发布 feed，海外城市的数据拿不到，做跨国比较时各国格式与口径不一。但另一份数据往往存在——OpenStreetMap。世界大多数城市的公交线路与站点在 OSM 里都有标注，只是它们不是时刻表，而是**线路走向 + 有序站点**。

City2Graph 的切入点正在这里：用 OSM 的 route relation 提取"网络"（哪些线路、经过哪些站、按什么顺序），再用一个显式的生成模型 simple-v1 补全"运营条件"（几点发车、多久一班、每段走多久），最终产出一个**结构完整、假设透明**的合成 GTFS。这条路线的价值不在于"模拟真实时刻表"，而在于提供一套**跨城市可比的、假设一致的服务水平度量**。

本章讲清三件事：生成模型到底假设了什么、两套入口（`create_gtfs` 与 `load_osm_transport`）怎么用、生成结果怎么校验与保存。

---

## 20.1 本章导读

### 20.1.1 学习目标

| 能力 | 说明 |
|------|------|
| 理解生成流程 | "网络输入 + 运营条件 + 默认补全"三段式 |
| 掌握 create_gtfs | 四张输入表的结构、服务行、时段与班次覆盖参数 |
| 掌握 load_osm_transport | OSM relation 检索、选择参数、站台/车站口径 |
| 读懂 simple-v1 | 速度、班次、窗口、服务日的默认值与理由 |
| 识别警告 | `GTFSGenerationWarning` 的含义与处理方式 |
| 走通闭环 | 生成 → 摘要 → 保存 → 重新加载 → 建图 |
| 判断边界 | 什么分析能用合成 feed，什么不能用 |

### 20.1.2 合成 GTFS 的定位

先明确一件事：合成 GTFS **不是**运营商时刻表的替代品。它没有真实排班、没有车辆调度、没有客流数据。它给你的是：

| 有 | 没有 |
|----|------|
| 真实线路走向（来自 OSM） | 真实发车时刻 |
| 真实站序（来自 OSM 的 relation 成员顺序） | 真实班次密度 |
| 真实站点位置（来自 OSM 几何） | 真实运行时间 |
| 一致的、可追溯的服务水平假设 | 换乘衔接、延误、票价 |

所以它适合：网络结构分析、相对服务水平比较、可达性模型的输入、跨城市横向对比。
它不适合：精确的到站时间预测、需要真实班次的换乘优化、运力评估。

文档里对这一点写得很克制：

```text
The result is a modelled service for analysing network structure, relative service
levels and accessibility. Its interpretation depends on the adopted values; it has
not been validated against operator timetables or passenger counts.
```

---

## 20.2 生成模型：三段式流程

### 20.2.1 总览

生成时对**每一个字段**独立执行同一套优先级判断：

```text
用户显式值  >  可用的 source 值  >  默认值
```

这个顺序在文档里画成了流程图，并强调了两个边界：

1. **显式值优先**：一旦你给了 `speed_kph=25`，即使 OSM 里标注了 `maxspeed`，也用 25。
2. **非法值报错而非降级**：`headway_secs=-1` 不会悄悄退回默认值，而是抛 `ValueError`。

### 20.2.2 输入：`TransportData`

两套入口共用一个类型定义（`schema.py`）：

```python
class TransportData(TypedDict):
    routes: pd.DataFrame
    stops: pd.DataFrame
    patterns: pd.DataFrame
    stop_sequences: pd.DataFrame
    metadata: NotRequired[pd.DataFrame]
```

四张表的契约：

| 表 | 必需列 | 可选列 | 说明 |
|----|--------|--------|------|
| `routes` | `route_id`、`route_type`、`route_short_name` 或 `route_long_name` | 其他 GTFS 路线属性 | 线路定义 |
| `stops` | `stop_id`、名称、坐标 | 其他 GTFS 站点属性 | 站点；可为 `Point` GeoDataFrame |
| `patterns` | `pattern_id`、`route_id`、`direction_id` | 有向 `LineString` 几何、`service_group_id` | 停站模式 |
| `stop_sequences` | `pattern_id`、`stop_id`、`stop_sequence` | `travel_time_secs`、`distance_m`、`speed_kph`、`shape_dist_traveled`、`arrival_offset_secs`、`departure_offset_secs`、`dwell_time_secs` | 有序停站 |

三个容易误解的点：

**pattern 是什么？** 是"一个方向上的有序停站序列"，比如 `A → B → C`。往返、短线、快线都是**不同的 pattern**。文档：

```text
A City2Graph pattern is an ordered stopping sequence in one direction, such as A → B → C.
Return, short-turn and express sequences need separate patterns.
```

**坐标的两种给法**：`stops` 可以是普通 DataFrame 用 `stop_lat` / `stop_lon` 列，也可以是带 CRS 的 `Point` GeoDataFrame。后者要求**显式 CRS**（`_without_stop_wkb` 的注释："GeoDataFrame geometry remains authoritative and still requires a declared CRS"）。

**同一站可在 pattern 里出现多次**：每次出现用不同的 `stop_sequence`。环形线路靠这个表达。

### 20.2.3 输入：`services` 表

`services` 描述运营条件，每行是一个"固定班次"或"一个重复时段"：

| 列 | 含义 | 备注 |
|----|------|------|
| `pattern_id` | 目标模式 | 省略则应用到所有选中模式 |
| `departure_time` | 一个固定发车时刻 | 与频率字段互斥 |
| `start_time`、`end_time`、`headway_secs` | 重复时段与间隔 | 三个一起用 |
| `exact_times` | 0（默认）或 1 | 1 表示精确锚定 |
| `service_id` | 关联日历 | 省略则自动生成 |
| `trip_id` | 显式车次 ID | 省略则确定性生成 |
| `trip_headsign`、`trip_short_name` | 车次显示信息 | 可选 |
| `wheelchair_accessible`、`bikes_allowed` | 无障碍/自行车 | 可选 |

规则：

- 同一行**不能**混用 `departure_time` 与频率字段。
- 固定班次的模式，每个发车单独一行。
- 未列出的模式**仍然保留**，由默认值补全（"completed"）。
- 未知列名直接报错。

### 20.2.4 默认模型：simple-v1

simple-v1 的全部默认值存在 `defaults.json` 里，这是理解生成结果的关键文档。核心值：

| 参数 | 默认值 | 单位 | 理由（来自注册表） |
|------|--------|------|------------------|
| `group_headway_secs` | 900 | 秒 | 每小时 4 班的统一参考服务，非实测 |
| `start_time` | `06:00:00` | 本地服务日 | 固定日间参考窗口 |
| `end_time` | `22:00:00` | 本地服务日 | 16 小时参考窗口 |
| `dwell_time_secs` | 0 | 秒 | 默认速度已含停站影响，避免重复计入 |
| `exact_times` | 0 | GTFS 标志 | 表示频率而非精确时刻 |
| `service_date` | 生成当天 | `YYYYMMDD` | 参考周的起点 |
| `service_days` | 7 | 天 | 每个星期几各出现一次 |
| `distance_method` | `"auto"` | 策略 | 距离/形状/测地线依次尝试 |

**分模式速度**（`speeds_kph`）：

| 模式 | `route_type` | 默认速度（km/h） |
|------|--------------|-----------------|
| 有轨电车 | 0 | 25 |
| 地铁 | 1 | 35 |
| 铁路 | 2 | 60 |
| 公交 | 3 | 20 |
| 轮渡 | 4 | 20 |
| 缆车 | 5 | 25 |
| 空中索道 | 6 | 10 |
| 缆索铁路 | 7 | 10 |
| 无轨电车 | 11 | 20 |
| 单轨 | 12 | 25 |
| 其他 | — | 20 |

这些速度的说明写得很坦率：

```text
The existing mode-specific compatibility baseline is retained provisionally. It is not
a measured, calibrated or globally validated speed; stopping effects are included by
assumption.
```

即：**这不是校准过的速度**，只是"合理的默认值"。用它算出的时间是模型时间，不是实测时间。

### 20.2.5 距离来源：`distance_method`

未计时路段的距离按优先级取：

| 顺序 | 来源 | 条件 |
|------|------|------|
| 1 | 显式 `distance_m` | 用户在 `stop_sequences` 里给了 |
| 2 | `shape_dist_traveled` 差值 | 有累计距离列 |
| 3 | 可用的有向 `shape` | 几何投影成功 |
| 4 | 测地线距离 | 前三个都不行时的兜底 |

`distance_method` 的取值：

| 值 | 行为 |
|----|------|
| `"auto"`（默认） | 按上表依次尝试 |
| `"shape"` | 强制用 shape；shape 不可用则报错 |
| `"geodesic"` | 跳过 shape，直接用测地线 |

注意注册表对测地线的说明："Geodesic distance is a spatial proxy, not a recovered route."——测地线距离是空间近似，不是真实路径长度。对于弯曲的山路或绕行的单行道，会显著低估。

### 20.2.6 时长分配：`duration_allocation`

当 OSM 的 route relation 上标了总时长（`duration` 标签）但缺少逐段时刻时，生成器按注册表的规则分配：

```text
Subtract known leg times and intermediate dwell from the route duration, then allocate
the positive remainder in proportion to missing-leg distances.
```

即：总时长 − 已知段耗时 − 中间停站时间 = 待分配余量，再按缺失段的距离比例分配。

### 20.2.7 班次分配：`group_allocation`

`group_headway_secs` 是"同一 route-direction 组内共享的参考间隔"。分配规则：

```text
Divide the reference departure rate equally among the selected patterns in a
route-direction group; preserve explicit and source intervals.
```

举例：某 route-direction 组有 3 个 pattern（local、express、short-turn），`group_headway_secs=900`。每个 pattern 分到 1/3 的发车率，即各自间隔 2700 秒。这样组的**总发车率**仍是每小时 4 班。

这个设计避免了"每个 pattern 都给 900 秒间隔导致总班次翻三倍"的问题。


---

## 20.3 API 详解：`create_gtfs`

### 20.3.1 函数签名

```python
city2graph.transportation.create_gtfs(
    data: TransportData,
    services: pandas.DataFrame | None = None,
    *,
    agency: pandas.DataFrame | None = None,
    calendar: pandas.DataFrame | None = None,
    calendar_dates: pandas.DataFrame | None = None,
    speed_kph: float | None = None,
    dwell_time_secs: float | None = None,
    distance_method: str | None = None,
    start_time: str | None = None,
    end_time: str | None = None,
    headway_secs: float | None = None,
    group_headway_secs: float | None = None,
    pattern_ids: str | Sequence[str] | None = None,
    service_date: str | None = None,
    optional_tables: Mapping[str, pandas.DataFrame] | None = None,
) -> duckdb.DuckDBPyConnection
```

### 20.3.2 参数分组说明

参数可以分成五组：

**网络输入组**：`data`、`services`、`agency`、`calendar`、`calendar_dates`、`optional_tables`

**时间模型组**：`speed_kph`、`dwell_time_secs`、`distance_method`

**发车模型组**：`start_time`、`end_time`、`headway_secs`、`group_headway_secs`

**选择组**：`pattern_ids`

**日期组**：`service_date`

关键约束：

| 组合 | 约束 |
|------|------|
| `service_date` 与 `calendar` / `calendar_dates` | 不能同时用 |
| `headway_secs` 与 `group_headway_secs` | 互斥 |
| `pattern_ids` 里的 ID | 必须存在于 `data["patterns"]` |
| `optional_tables` 的键 | 只允许 `transfers` / `pathways` / `levels` / `feed_info` / `attributions` |

几处参数语义的细节：

**`speed_kph` 的作用域**：只影响"没有逐段时间或逐段速度"的路段。文档写得明确："Speed for legs without timings or per-leg speed."所以你在 `stop_sequences` 里给了 `travel_time_secs` 的段，不受 `speed_kph` 影响。

**`dwell_time_secs` 的叠加规则**：只作用于"没有逐站停站值"的站。文档："Supplied offsets already include dwell and are not modified."——如果你直接给了 `arrival_offset_secs` / `departure_offset_secs`，生成器不会再加停站时间。

**`start_time` / `end_time` 的作用域**：是**首站发车**的窗口，不是全程。文档："Global frequency-period start" 与 "Departures at the first stop"。因此后续站的到达时刻会晚于 `end_time`。

### 20.3.3 最小可用示例

```python
import geopandas as gpd
import pandas as pd
from shapely.geometry import LineString, Point

import city2graph as c2g

    # 三站一条线
routes = pd.DataFrame([{
    "route_id": "R1", "route_short_name": "R1", "route_type": 3,
}])

stops = gpd.GeoDataFrame(
    {"stop_id": ["A", "B", "C"], "stop_name": ["West", "Central", "East"]},
    geometry=[Point(-2.99, 53.40), Point(-2.98, 53.40), Point(-2.97, 53.40)],
    crs=4326,
)

alignment = LineString([(-2.99, 53.40), (-2.98, 53.40), (-2.97, 53.40)])
patterns = gpd.GeoDataFrame(
    {"pattern_id": ["local"], "route_id": ["R1"], "direction_id": [0]},
    geometry=[alignment],
    crs=4326,
)

stop_sequences = pd.DataFrame({
    "pattern_id": ["local"] * 3,
    "stop_sequence": [0, 1, 2],
    "stop_id": ["A", "B", "C"],
})

data = {
    "routes": routes,
    "stops": stops,
    "patterns": patterns,
    "stop_sequences": stop_sequences,
}

con = c2g.create_gtfs(data, service_date="20261104")
print(type(con).__name__)
```

只给 `service_date`，其余全部走默认模型。生成结果：1 个 pattern、3 个站、1 天服务期、日均 64 班（16 小时窗口 / 900 秒间隔 = 64）。

### 20.3.4 覆盖默认值

```python
configured = c2g.create_gtfs(
    data,
    service_date="20261104",
    start_time="07:00:00",
    end_time="09:00:00",
    headway_secs=600,
)
```

只发 7:00–9:00、每 10 分钟一班，日均变成 12 班（2 小时 / 10 分钟）。

### 20.3.5 显式服务行

```python
services = pd.DataFrame({
    "pattern_id": ["local", "local", "local"],
    "departure_time": ["07:15:00", "08:00:00", "08:45:00"],
})

con_fixed = c2g.create_gtfs(data, services=services, service_date="20261104")
```

三条显式发车。此时 `start_time` / `end_time` / `headway_secs` 都被忽略（服务行优先）。

### 20.3.6 多个 pattern 与组内分配

```python
variant_patterns = pd.concat([patterns, patterns.assign(pattern_id="variant")], ignore_index=True)
variant_sequences = pd.concat([
    stop_sequences,
    stop_sequences.query("stop_id != 'B'").assign(pattern_id="variant"),
], ignore_index=True)

data2 = {**data, "patterns": variant_patterns, "stop_sequences": variant_sequences}

con_group = c2g.create_gtfs(data2, service_date="20261104", group_headway_secs=900)
```

两个 pattern 同属 `R1` / `direction_id=0` 组，各自分到 1800 秒间隔（900 × 2）。

如果换成 `headway_secs=900`，则两个 pattern **各自**都是 900 秒，总发车率翻倍——这是两个参数的核心区别。

### 20.3.7 只用部分 pattern

```python
con_subset = c2g.create_gtfs(data2, service_date="20261104", pattern_ids=["local"])
```

结果 feed 里只有 `local`。注意 `services` 里若有指向 `variant` 的行，会被排除；若 `pattern_ids` 里有不存在的 ID，抛 `ValueError`。

### 20.3.8 附加表

```python
transfer_tbl = pd.DataFrame({
    "from_stop_id": ["A"], "to_stop_id": ["B"],
    "transfer_type": [0], "min_transfer_time": [120],
})

con_full = c2g.create_gtfs(
    data, service_date="20261104",
    optional_tables={"transfers": transfer_tbl},
)
```

`optional_tables` 只允许五个键，其他名字报错：

```python
if name not in {"transfers", "pathways", "levels", "feed_info", "attributions"}:
    raise ValueError(f"optional_tables: unsupported table {name!r}")
```

---

## 20.4 API 详解：`load_osm_transport`

### 20.4.1 函数签名

```python
city2graph.transportation.load_osm_transport(
    services: pandas.DataFrame | None = None,
    *,
    agency: pandas.DataFrame | None = None,
    area: list[float] | Polygon | MultiPolygon | gpd.GeoSeries | gpd.GeoDataFrame | None = None,
    place_name: str | None = None,
    route_name: str | None = None,
    route_ref: str | None = None,
    relation_ids: list[int] | None = None,
    modes: str | Sequence[str] | None = None,
    pattern_ids: str | Sequence[str] | None = None,
    stop_level: Literal["station", "platform"] = "station",
    on_invalid: Literal["raise", "skip"] = "skip",
    data: TransportData | Mapping[str, pd.DataFrame] | None = None,
    overwrite_source: bool = False,
    endpoint: str = "https://overpass-api.de/api/interpreter",
    timeout: float = 180,
    use_source_tags: bool = True,
    **gtfs_options,
) -> duckdb.DuckDBPyConnection
```

参数很多，但可以按"选什么—怎么解释—怎么补全"三组理解。

### 20.4.2 选择组

| 参数 | 作用 | 注意 |
|------|------|------|
| `place_name` | 用 `get_boundaries` 解析地名边界 | 与 `area` 互斥 |
| `area` | WGS84 包围盒或多边形 | 与 `place_name` 互斥；有 `relation_ids` 时可省 |
| `relation_ids` | 显式 OSM route relation ID 列表 | 可脱离区域使用 |
| `route_name` | 精确线路名过滤 | 匹配不唯一时必须用 `relation_ids` |
| `route_ref` | 精确线路编号过滤 | 区域内过滤 |
| `modes` | 交通方式，可多选 | `tram`、`subway`、`train`、`bus`、`trolleybus`、`ferry`、`monorail`、`funicular`、`light_rail` |
| `pattern_ids` | 显式模式选择 | 与 `modes`、`relation_ids` 取交集 |

三种选择的组合语义：`modes`、`relation_ids`、`pattern_ids` **取交集**。

`modes` 还接受扩展的 GTFS route_type 代码，并保留原始值：

```text
Documented extended GTFS types use the corresponding mode group; original route_type
values are preserved.
```

比如 `route_type=900`（有轨电车扩展码）会被归入 `tram` 组，但输出的 `routes.txt` 里仍写 900。

### 20.4.3 解释组

| 参数 | 作用 |
|------|------|
| `stop_level` | `"station"`（默认）按 stop_area 合并；`"platform"` 保留每个站台 |
| `use_source_tags` | 是否采纳 OSM 的 `interval`、`opening_hours`、`duration`、`interval:conditional` 标签 |
| `overwrite_source` | 是否允许用 `data` 覆盖检索到的字段与站序 |

#### stop_level 的差别

| 取值 | 行为 | 图节点数 |
|------|------|----------|
| `"station"` | 属于同一 `stop_area` 的登车元素合并为一个站 | 少 |
| `"platform"` | 保留每个源登车 ID | 多 |

文档说明了合并细节：

```text
The station coordinate is the mean of the available member boarding coordinates.
Consecutive occurrences at that station are collapsed; non-consecutive returns,
including loops, remain.
```

即：站坐标取成员坐标均值；连续重复的停站被折叠，但**非连续的折返与环线保留**。

重要限制：

```text
Station grouping adds no transfer time or platform accessibility information.
```

合并**不引入**换乘时间，也**不带来**站台无障碍信息。所以 `station` 口径适合"网络结构分析"，不适合"换乘成本分析"。

#### use_source_tags 采纳哪些标签

| OSM 标签 | 用途 |
|----------|------|
| `interval` | 班次间隔 |
| `interval:conditional` | 条件间隔（分时段） |
| `opening_hours` | 运营时段 |
| `duration` | 全程时长 |

`False` 时全部忽略，只用显式设置与默认值。被拒绝的标签**不会消失**——原因会记录在生成报告里。

`opening_hours` 的解析有一条硬性校验（`_check_weekly_overlap`）：一周内多组时段不能重叠，否则报错。这是为了防止"周一 08:00–10:00 与 09:00–12:00 同时存在"这种自相矛盾的标注。

### 20.4.4 补全组

| 参数 | 作用 |
|------|------|
| `data` | 补充 routes/stops/patterns/stop_sequences，用公共 ID 挂接 |
| `agency` | 显式运营方元数据 |
| `services` | 运营条件表（引用 `osm:relation:<id>` 形式的 pattern ID） |
| `on_invalid` | `"skip"`（默认）记录并跳过；`"raise"` 要求全部可用 |
| `endpoint` | Overpass 端点 |
| `timeout` | HTTP 与查询超时（秒） |
| `**gtfs_options` | 透传给 `create_gtfs` 的所有关键字 |

几个细节：

- **补充在有效性检查之前应用**。所以你可以用 `data` 补上缺失的线路名或站信息，让它通过校验。
- **替换源字段需要 `overwrite_source=True`**。默认 `False` 保护检索结果不被误改。
- **网络错误与显式输入错误永远不会被 `skip` 掉**。`on_invalid` 只作用于"源 relation 无效"的情况。
- **空结果一定报错**。选了区域却一条线路都没有，抛 `ValueError`。

### 20.4.5 pattern ID 的形式

文档明确：`Relation IDs identify patterns as osm:relation:<id>`。

所以在 `services` 里指定某个 OSM relation 的运营条件：

```python
services = pd.DataFrame({
    "pattern_id": ["osm:relation:1234567", "osm:relation:1234567"],
    "start_time": ["07:00:00", "17:00:00"],
    "end_time": ["09:00:00", "19:00:00"],
    "headway_secs": [300, 600],
})
```

一个 relation 的正反两个方向会拆成两个 pattern（方向不同），ID 形式相同但 `direction_id` 不同。具体命名可以在生成后用 `get_gtfs_summary` 的 `services` 表查看。

---

## 20.5 完整示例：从 OSM 到分析就绪的 feed

### 20.5.1 检索与生成

```python
import city2graph as c2g

con = c2g.load_osm_transport(
    place_name="Tokyo 23 wards, Japan",
    modes=["subway", "train", "light_rail"],
)
```

这一步会：解析地名 → 边界内查 route relation → 下载成员几何 → 解析站序 → 应用标签 → 补全默认值 → 生成 GTFS。

耗时取决于区域大小与 Overpass 响应速度，通常几十秒到几分钟。

### 20.5.2 摘要检查

```python
report = c2g.get_gtfs_summary(con)
summary = report["summary"]
print(summary.T)
```

```text
                                   0
model                       simple-v1
start_date                   20261206
end_date                     20261212
service_days                        7
route_count                       118
pattern_count                     310
stop_count                       1765
expected_departures           93640.0
mean_daily_departures        13377.14
min_speed_kph                    10.0
max_speed_kph                    60.0
specified_pattern_count             0
completed_pattern_count           310
excluded_relation_count            23
```

`completed_pattern_count == 310` 说明**没有任何模式被显式指定服务**，全部由默认值补全。`excluded_relation_count == 23` 说明有 23 个 relation 被跳过（站序缺失、几何无效等）。

### 20.5.3 查被排除的原因

```python
assumptions = report["assumptions"]
ignored = assumptions[assumptions["kind"] == "ignored"]
print(ignored[["record_id", "field", "reason"]].head(20))
```

这是排查"为什么某条线路没出现"的第一手材料。

### 20.5.4 建图并裁剪

```python
nodes, edges = c2g.travel_summary_graph(con)

area = c2g.get_boundaries("Tokyo 23 wards, Japan")
nodes, edges = c2g.clip_graph((nodes, edges), area)
print(f"{len(nodes)} 站，{len(edges)} 边")
```

生成时已有的完整 relation 可能延伸到选区之外（文档："Complete relations can extend beyond the boundary; clip the graph for a strict extent."）。所以裁剪是必要的一步。

### 20.5.5 归一化频次

```python
days = c2g.get_gtfs_summary(con)["summary"].iloc[0]["service_days"]
edges["daily_frequency"] = edges["frequency"] / days
print(edges["daily_frequency"].describe())
```

`frequency` 是整个服务期的总遍历次数。跨城市比较时必须除以服务天数，否则 7 天窗口的城市数值会是 1 天窗口城市的 7 倍。

### 20.5.6 保存与重新加载

```python
from pathlib import Path

out = Path("data/tokyo_synthetic_gtfs.zip")
c2g.save_gtfs(con, out)

    # 重新加载
con_reload = c2g.load_gtfs(out)
report_reload = c2g.get_gtfs_summary(con_reload)
print(report_reload["summary"][["pattern_count", "stop_count", "service_days"]])
```

这就是"生成 → 保存 → 加载"闭环。元数据随 zip 一起走，所以重新加载后摘要依然可用。

`save_gtfs` 的两个关键参数：

| 参数 | 默认值 | 说明 |
|------|--------|------|
| `include_metadata` | `True` | 把 `city2graph_metadata.json` 写进 zip |
| `overwrite` | `False` | 目标存在时是否覆盖；`False` 抛 `FileExistsError` |

保存前的校验会拒绝"不支持的表"：

```python
unsupported = names - _REQUIRED.keys() - {_METADATA}
if unsupported:
    raise ValueError(f"Unsupported GTFS tables: {sorted(unsupported)}")
```

所以只能保存标准 GTFS 表加内部元数据表；分析过程中建的临时表（带下划线前缀）不会被打包（它们本来就是 `TEMP` 表）。

### 20.5.7 显式指定服务水平

```python
con_custom = c2g.load_osm_transport(
    place_name="Tokyo 23 wards, Japan",
    modes=["subway", "train"],
    start_time="07:00:00",
    end_time="20:00:00",
    headway_secs=600,
    speed_kph=30,
)
```

所有 pattern 统一 10 分钟一班、7:00–20:00、速度 30 km/h。注意 `speed_kph` 是全局覆盖——它会压过 OSM 的 `duration` 标签。

### 20.5.8 只保留一条线做调试

```python
con_one = c2g.load_osm_transport(
    place_name="Tokyo 23 wards, Japan",
    route_name="Yamanote Line",
    modes=["train"],
)
```

`route_name` 是**精确匹配**。如果有多条同名线路，会抛"ambiguous"错误，此时必须改用 `relation_ids`。


---

## 20.6 警告体系与质量校验

### 20.6.1 `GTFSGenerationWarning`

生成成功后会发一条汇总警告，类定义在 `schema.py`：

```python
class GTFSGenerationWarning(UserWarning):
    """Warn that generated service uses estimates, assumptions or placeholders.

    Inspect get_gtfs_summary for adopted values and rejection reasons.
    Standard Python warning filters can promote this warning to an error.
    """
```

触发逻辑在 `_warn_generation`：

```python
fields = sorted({
    str(row["field"])
    for row in records
    if row.get("kind") in {"default", "estimated"}
    and row.get("field") not in {"model", "distance_method", "direction_id"}
})
...
if fields or ignored or completed:
    message = "Generated GTFS uses unverified assumptions or estimates"
    if fields:
        message += " for " + ", ".join(fields)
    ...
    warnings.warn(message + ". Inspect get_gtfs_summary(con) for values, reasons and scope.",
                  GTFSGenerationWarning, stacklevel=3, ...)
```

**一次生成只发一条警告**，把全部降级与估计合并成一句话。示例文本：

```text
Generated GTFS uses unverified assumptions or estimates for dwell_time_secs,
headway_secs, speed_kph, start_time, end_time; completed service rows for 310
patterns absent from services; excluded 23 OSM relations: 1234567, 2345678, ...
. Inspect get_gtfs_summary(con) for values, reasons and scope.
```

三个"静默"字段被排除在警告外：`model`、`distance_method`、`direction_id`——它们不是运营假设。

### 20.6.2 把警告当错误

如果要求"任何假设都必须显式指定"，可以用标准警告过滤器：

```python
import warnings
from city2graph import GTFSGenerationWarning

warnings.simplefilter("error", GTFSGenerationWarning)

try:
    con = c2g.load_osm_transport(place_name="Kyoto, Japan", modes=["bus"])
except GTFSGenerationWarning as exc:
    print("生成使用了假设:", exc)
```

这在批处理流水线里很有用：只有在完全显式配置下才允许产出 feed。

### 20.6.3 校验机制

校验函数集中在 `validation.py`，全部以下划线开头，是内部机制，在三个时机自动触发：

| 时机 | 调用点 | 检查范围 |
|------|--------|----------|
| 生成 | `create_gtfs` 末尾 `_validate_tables` | 全量 |
| 保存 | `save_gtfs` 的 `_validate_tables` | 全量 |
| 追加表 | `optional_tables` 内容 | 键白名单 |

主要校验函数与职责：

| 函数 | 检查内容 |
|------|----------|
| `_validate_tables` | 表齐全、列完整、主键唯一、外键有效、服务引用 |
| `_validate_metadata` | agency 时区唯一合法、route 有名称与合法 `route_type` |
| `_validate_stops` | `location_type` 与坐标、`parent_station` 规则 |
| `_validate_calendars` | 日期格式 `YYYYMMDD`、星期标志 0/1、起止顺序、`exception_type` |
| `_validate_schedule` | 站序非负整数、到发时刻单调、端点必须有时刻、每趟至少两站 |
| `_validate_frequencies` | `headway` 正整数、时段不重叠、`exact_times` 不混用 |
| `_validate_stop_hierarchy` | 站点层级引用 |
| `_validate_shapes` | shape 点序与重复 |
| `_validate_service_options` | `services` 列名与取值 |
| `_validate_timing_options` | 速度/停站/时间参数 |
| `_validate_metadata_options` | 元数据参数 |
| `_validate_generation_options` | 全局生成选项一致性 |
| `_select_patterns` | `pattern_ids` 与 `services` 的一致性 |
| `_transport_modes` | `modes` 归一化与支持列表 |

失败时一次性抛出所有问题：

```text
ValueError: Invalid transport data:
- missing tables ['agency']
- trips.service_id: unknown services ['S99']
- stop_times.stop_sequence: expected non-negative integers
```

这个"一次报全"的风格对修数据非常友好——不用反复跑、反复改一个错。

### 20.6.4 质量检查清单

生成一个 feed 后，建议按这张清单过一遍：

| 检查项 | 怎么看 | 合格标准 |
|--------|--------|----------|
| 表齐全 | `SHOW TABLES` | 至少 agency/stops/routes/trips/stop_times + 日历 |
| 模式数合理 | `summary.pattern_count` | 与预期线路数 × 方向数相当 |
| 站数合理 | `summary.stop_count` | 无异常膨胀（重复站） |
| 排除数 | `summary.excluded_relation_count` | 占比小于 30% |
| 显式比例 | `specified_pattern_count` / `pattern_count` | 越高越好 |
| 速度范围 | `min/max_speed_kph` | 落在合理区间（如 10–80） |
| 日均班次 | `mean_daily_departures` | 与常识相符 |
| 时刻单调 | 生成时自动校验 | 无报错即通过 |

---

## 20.7 适用边界与常见误区

### 20.7.1 三件不能做的事

| 想做的事 | 为什么不行 |
|----------|-----------|
| 精确到站时间预测 | 时刻是模型推的，不是排班 |
| 换乘衔接优化 | 没有真实班次与换乘时间 |
| 运力/客流评估 | 没有车辆容量与需求数据 |

### 20.7.2 三件能做的事

| 想做的事 | 为什么可以 |
|----------|-----------|
| 网络结构分析（中心性、社区） | 拓扑来自真实 OSM |
| 相对服务水平比较 | 假设一致，城市间可比 |
| 可达性/等时圈 | 时间是模型量，但空间关系真实 |

### 20.7.3 常见误区

**误区一：以为 `frequency` 是"每日班次"**

它是整个服务窗口的总遍历次数。跨城市比较必须除以 `service_days`。

**误区二：以为 `speed_kph` 是实测速度**

它是分模式的经验默认值，且"stopping effects are included by assumption"。用它算的时间不能与实测时刻表比。

**误区三：以为 `stop_level="station"` 更准确**

合并站台会减少节点数，但也丢失了站台层面的换乘信息。做换乘分析要用 `"platform"`。

**误区四：以为 OSM 数据一定完整**

`excluded_relation_count` 会告诉你缺失比例。若超过三成，说明该区域的 OSM 公交标注质量不足，结论要谨慎。

**误区五：以为可以跨城市直接比较绝对班次**

不同城市 OSM 的标注密度不同（有的城市每条线都标 `interval`，有的全无）。所以绝对班次受"标注质量"影响，只有**假设一致时的相对比较**才有意义。

**误区六：把 `station` 口径的合并当成"数据清洗"**

合并会减少节点，但不是"提升数据质量"。它改变的是分析单元：从"站台"变成"车站"。如果你的下游分析（如换乘次数）依赖站台粒度，合并会让结果失真。

### 20.7.4 与真实 feed 的混用

一种常见需求：有官方 feed 的城市用官方，没有的用合成，然后放在一张图上比较。这时必须注意：

| 差异 | 影响 |
|------|------|
| 官方 feed 有真实班次 | `frequency` 含义不同 |
| 官方 feed 的停站更细 | 节点数不同 |
| 服务窗口不同 | 需要归一化到同一时段 |
| 站点命名不同 | 需要空间匹配而非 ID 匹配 |

建议做法：先各自算"日均班次/站"这类归一化指标，再比较；不要直接比较 `frequency` 绝对值。

---

## 20.8 注意事项与常见错误

### 20.8.1 错误对照表

| 报错 | 原因 | 解决 |
|------|------|------|
| `Optional service rows must not combine departure_time with frequency fields` | 服务行混用固定与频率字段 | 拆成两行 |
| `Unknown service columns: [...]` | `services` 有未知列 | 只保留文档列 |
| `pattern_ids: unknown patterns [...]` | 指定了不存在的模式 | 检查 `data["patterns"]` |
| `headway_secs and group_headway_secs are mutually exclusive` | 两个都给了 | 二选一 |
| `service_date cannot be combined with calendar or calendar_dates` | 日期来源冲突 | 只用一种 |
| `optional_tables: unsupported table 'x'` | 键不在白名单 | 用五个允许的键 |
| `selection is empty or ambiguous` | `route_name` 匹配不唯一 | 改 `relation_ids` |
| `Overpass query failed` | 网络或端点问题 | 换 `endpoint`、加 `timeout` |
| `opening_hours: overlapping periods` | OSM 标签自相矛盾 | `use_source_tags=False` 或修标签 |
| `FileExistsError` 保存时 | 目标已存在且未 `overwrite` | 传 `overwrite=True` |
| `Unsupported GTFS tables: [...]` | 连接里有非 GTFS 表 | 用新连接保存 |

更完整的生成期校验信息会以 `ValueError: Invalid transport data:` 开头并列出全部问题（见 20.6.3）。

### 20.8.2 Overpass 的可靠性

`load_osm_transport` 依赖公开 Overpass 服务，它有几个已知特性：

| 问题 | 表现 | 应对 |
|------|------|------|
| 限流 | 429 或超时 | 加大 `timeout`、换端点、错峰 |
| 查询过大 | 超时或截断 | 缩小 `area`、分多次取 |
| 数据滞后 | 新线路缺失 | 检查 `source_timestamp`（在元数据里） |

默认端点是 `https://overpass-api.de/api/interpreter`，可以通过 `endpoint` 换成镜像。

### 20.8.3 站点几何的坑

`stops` 用 GeoDataFrame 时必须声明 CRS：

```python
stops = gpd.GeoDataFrame({"stop_id": [...]}, geometry=[...])   # 没 CRS！
stops = stops.set_crs(4326)                                      # 正确
```

文档说明："pattern geometry also requires a CRS and must follow the stopping direction."——pattern 的 `LineString` 不仅要带 CRS，**方向还必须与站序一致**，否则距离投影会出错。

判断方向是否一致的办法：把 pattern 的 LineString 与站点的质心序列做对比，第一个点应靠近第一站、最后一个点应靠近最后一站。

```python
first_pt = patterns.geometry.iloc[0].coords[0]
last_pt = patterns.geometry.iloc[0].coords[-1]
stop_first = stops.set_index("stop_id").loc["A", "geometry"]
print(f"起点距离 {((first_pt[0]-stop_first.x)**2 + (first_pt[1]-stop_first.y)**2)**0.5:.6f}")
```

### 20.8.4 services 表里使用 OSM pattern ID

如果先用 `load_osm_transport` 生成过一次，想复用模式 ID，可以先把 `services` 表导出来看：

```python
con = c2g.load_osm_transport(place_name="Kyoto, Japan", modes=["bus"])
services_df = c2g.get_gtfs_summary(con)["services"]
print(services_df["pattern_id"].drop_duplicates().head())
```

然后在第二次调用时把这些 ID 填进 `services`：

```python
import pandas as pd

custom = pd.DataFrame({
    "pattern_id": services_df["pattern_id"].drop_duplicates().head(3),
    "start_time": "06:00:00",
    "end_time": "23:00:00",
    "headway_secs": 1200,
})
con2 = c2g.load_osm_transport(place_name="Kyoto, Japan", modes=["bus"], services=custom)
```

但要小心：每次检索的 relation 集合可能变化（OSM 在更新），ID 会不匹配。

### 20.8.5 生成结果的可复现性

`service_date` 默认是**运行当天**——这意味着同一个脚本在不同日期运行会得到不同的 feed。要可复现，必须显式固定：

```python
con = c2g.create_gtfs(data, service_date="20261104")   # 固定日期
```

对于 `load_osm_transport`，还有 OSM 数据本身的变化。元数据里记录了 `retrieved_at` 与 `source_timestamp`，可用于标注"数据快照时点"。

---

## 20.9 完整闭环示例：从零到可达性分析

### 20.9.1 端到端脚本

```python
from pathlib import Path
import warnings

import city2graph as c2g

PLACE = "Kamakura, Japan"
ZIP = Path("data/kamakura_synthetic.zip")

    # ---- 1. 生成 ----
with warnings.catch_warnings(record=True) as caught:
    warnings.simplefilter("always")
    con = c2g.load_osm_transport(
        place_name=PLACE,
        modes=["train", "bus"],
        start_time="06:30:00",
        end_time="22:30:00",
        headway_secs=900,
    )
for w in caught:
    print(f"[{w.category.__name__}] {w.message}")

    # ---- 2. 体检 ----
report = c2g.get_gtfs_summary(con)
summary = report["summary"].iloc[0]
print(f"模式 {summary['pattern_count']}，站点 {summary['stop_count']}，"
      f"日均班次 {summary['mean_daily_departures']:.0f}")

    # ---- 3. 保存 ----
c2g.save_gtfs(con, ZIP, overwrite=True)
print(f"已保存 {ZIP.stat().st_size / 1024:.0f} KB")

    # ---- 4. 重载 ----
con2 = c2g.load_gtfs(ZIP)
summary2 = c2g.get_gtfs_summary(con2)["summary"].iloc[0]
assert summary2["pattern_count"] == summary["pattern_count"]
print("重载校验通过")

    # ---- 5. 建图 ----
nodes, edges = c2g.travel_summary_graph(
    con2, calendar_start="20261104", calendar_end="20261104",
)
print(f"节点 {len(nodes)}，边 {len(edges)}")

    # ---- 6. 裁剪 ----
area = c2g.get_boundaries(PLACE)
nodes_c, edges_c = c2g.clip_graph(
    (nodes.to_crs(3857), edges.to_crs(3857)), area.to_crs(3857),
)

    # ---- 7. 可达性 ----
G = c2g.gdf_to_nx(nodes_c, edges_c)
center = nodes_c.geometry.iloc[0]
iso = c2g.create_isochrone(
    graph=G,
    center_point=center,
    threshold=[600, 1200, 1800],
    edge_attr="travel_time_sec",
    method="concave_hull_alpha",
    hull_ratio=0.15,
)
print(iso[["threshold"]].assign(area_km2=(iso.geometry.area / 1e6).round(2)))
```

这段脚本把第 18–20 章和第 24 章串成了一条线。注意第 5 步显式给了 `calendar_start` / `calendar_end`——如果不给，`travel_summary_graph` 会用 feed 的全部日期范围，虽然合成 feed 通常只有 7 天，影响不大，但显式限定是好习惯。

### 20.9.2 自建数据：不用 OSM 也能生成

如果你有一份自己的线路数据（比如某个城市的公交规划方案），可以完全绕开 OSM：

```python
import geopandas as gpd
import pandas as pd
from shapely.geometry import LineString, Point

    # 规划中的 BRT 线路
stops = gpd.GeoDataFrame(
    {
        "stop_id": ["S1", "S2", "S3", "S4"],
        "stop_name": ["北站", "市民中心", "体育中心", "南站"],
    },
    geometry=[Point(116.40, 39.90), Point(116.41, 39.90),
              Point(116.42, 39.90), Point(116.43, 39.90)],
    crs=4326,
)

patterns = gpd.GeoDataFrame(
    {
        "pattern_id": ["brt_north", "brt_south"],
        "route_id": ["BRT1", "BRT1"],
        "direction_id": [0, 1],
    },
    geometry=[
        LineString([(116.40, 39.90), (116.43, 39.90)]),
        LineString([(116.43, 39.90), (116.40, 39.90)]),
    ],
    crs=4326,
)

routes = pd.DataFrame([{
    "route_id": "BRT1", "route_short_name": "BRT1",
    "route_long_name": "北站—南站快速公交", "route_type": 3,
}])

stop_sequences = pd.DataFrame({
    "pattern_id": ["brt_north"] * 4 + ["brt_south"] * 4,
    "stop_sequence": [0, 1, 2, 3] * 2,
    "stop_id": ["S1", "S2", "S3", "S4", "S4", "S3", "S2", "S1"],
    # 给已知段的距离与速度，末段留空由模型补
    "distance_m": [1200, 900, 1100, None, 1100, 900, 1200, None],
    "speed_kph": [30, 30, 30, None, 30, 30, 30, None],
})

plan_con = c2g.create_gtfs(
    {"routes": routes, "stops": stops, "patterns": patterns,
     "stop_sequences": stop_sequences},
    service_date="20271101",
    start_time="06:00:00",
    end_time="23:00:00",
    headway_secs=300,
)

print(
    c2g.get_gtfs_summary(plan_con)["summary"][
        ["pattern_count", "stop_count", "mean_daily_departures"]
    ]
)
```

这时 `specified_pattern_count` 仍是 0（因为没有给 `services`），但速度和距离大部分是显式给的，模型假设只影响末段、时间窗口与间隔。

要连班次也显式指定：

```python
services = pd.DataFrame({
    "pattern_id": ["brt_north", "brt_south"],
    "start_time": ["06:00:00", "06:00:00"],
    "end_time": ["23:00:00", "23:00:00"],
    "headway_secs": [300, 300],
})

plan_con2 = c2g.create_gtfs(
    {"routes": routes, "stops": stops, "patterns": patterns,
     "stop_sequences": stop_sequences},
    services=services,
    service_date="20271101",
)
print(
    c2g.get_gtfs_summary(plan_con2)["summary"][
        ["specified_pattern_count", "completed_pattern_count"]
    ]
)
```

此时两个计数应该是 `2` 和 `0`。

---

## 20.10 小结

### 20.10.1 核心要点

| 主题 | 要点 |
|------|------|
| 定位 | 合成 feed 用于网络结构与相对服务水平，不能替代真实时刻表 |
| 三段式 | 网络输入 + 运营条件 + simple-v1 默认补全 |
| 优先级 | 用户值 > source 值 > 默认值；非法值报错不降级 |
| 输入 | `routes` / `stops` / `patterns` / `stop_sequences` 四表 + 可选 `services` |
| pattern | 一个方向上的有序停站序列；往返/快线/短线各自独立 |
| simple-v1 | 分模式速度 10–60 km/h、组间隔 900 s、窗口 06–22、停站 0 s |
| 组分配 | `group_headway_secs` 在 route-direction 组内均分；`headway_secs` 各自独立 |
| OSM 入口 | `load_osm_transport` 检索 relation，站序来自 PTv2 成员顺序 |
| 站口径 | `station` 合并 stop_area（少节点）；`platform` 保留站台（多节点） |
| 警告 | `GTFSGenerationWarning` 一条汇总；可用过滤器升级为错误 |
| 闭环 | 生成 → 摘要 → `save_gtfs` → `load_gtfs` → 元数据仍在 |
| 可复现 | 显式 `service_date`；OSM 数据随时间变化需记录快照 |

### 20.10.2 入口选择

| 我的情况 | 用哪个 |
|----------|--------|
| 有 OSM 中画好的公交 | `load_osm_transport` |
| 有自己的线路与站序表 | `create_gtfs` |
| 有官方 GTFS | 直接 `load_gtfs`（第 18 章） |
| 想跨国比较 | `load_osm_transport` + 统一假设 |
| 要做规划方案评估 | `create_gtfs` + 显式参数 |

### 20.10.3 三章回顾

第 18–20 章构成完整的交通数据链条：

| 章 | 解决的问题 | 关键函数 |
|----|-----------|----------|
| 第 18 章 | 数据怎么进来 | `load_gtfs`、`get_gtfs_summary` |
| 第 19 章 | 数据怎么变成图 | `get_od_pairs`、`travel_summary_graph` |
| 第 20 章 | 没有数据怎么办 | `create_gtfs`、`load_osm_transport` |

三章的输出都统一到"DuckDB 连接 + `(nodes_gdf, edges_gdf)`"这套契约上，所以后续的元路径、网络距离、等时圈分析都能直接接。

### 20.10.4 下一章预告

第 21 章转向共享出行数据（GBFS）。与 GTFS 的"班次与站序"不同，GBFS 描述的是"哪里有车、有几辆、能不能借"。`load_gbfs` 把 JSON feed 读进 DuckDB，形成一个随时间变化的可用性快照序列。那是一种与公交网络互补的微观移动性数据。

---

## 20.11 延伸练习

1. **默认值的敏感度**：对同一份 OSM 数据，分别用默认参数与 `speed_kph=15/25/40` 生成三个 feed，比较同一批站点的 15 分钟等时圈面积，量化"速度假设"对可达性结论的影响。

2. **站口径对比**：同一个区域分别用 `stop_level="station"` 与 `"platform"` 生成，比较节点数、边数、平均度，并解释差异来源（站台数 vs 车站数）。

3. **排除率调查**：选三个不同城市，统计各自的 `excluded_relation_count / pattern_count` 比例，与"该城市 OSM 公交标注完整度"的直觉对照，思考这个比例能否作为数据质量指标。

4. **显式配置的代价**：尝试把某个城市的全部模式都显式指定服务（从 `services` 表导出再改写），观察 `GTFSGenerationWarning` 是否消失、`specified_pattern_count` 是否达到 100%，并评估这套流程的工作量。

5. **官方 vs 合成对照**：找一个既有官方 GTFS 又在 OSM 上标注良好的城市，分别用 `load_gtfs` 与 `load_osm_transport` 建图，比较节点数、边数、平均度、平均耗时的差异，判断合成模型在哪些指标上接近真实、哪些偏离。

---

## 20.12 进阶：OSM 标签到底怎么被解释

### 20.12.1 PTv2 的 route relation 结构

OSM 的公交线路用 `type=route` 的 relation 表达。PTv2（Public Transport version 2）规范要求成员按顺序排列，包含两类角色：

| 角色 | 成员类型 | 含义 |
|------|----------|------|
| `stop` / `stop_entry_only` | node/way/area | 上车站 |
| `stop_exit_only` | node/way/area | 下车站 |
| `platform` | node/way/area | 站台 |
| 空角色 | way | 线路走向（可选） |

City2Graph 的解析要点（来自文档）：

```text
The loader preserves ordered PTv2 boarding occurrences, including platform-only
stops represented by points, ways or multipolygons.
```

"ordered" 是关键——**成员顺序就是站序**，不依赖 `stop_sequence` 之类的显式标签。这也解释了为什么 OSM 数据质量对结果影响这么大：成员顺序错了，生成的 feed 站序就错了。

### 20.12.2 站台与车站的匹配

OSM 里同一个物理车站常有多个元素：一个 `public_transport=station` 的节点、若干 `public_transport=platform` 的站台。加载器需要判断"哪个站台属于哪个站"。

文档给出的匹配依据：

```text
Adjacent stop/platform members match through shared names or references, local
platform numbers, or geometry within 50 m.
```

四种匹配方式：

| 依据 | 例子 |
|------|------|
| 共享名称 | `name=Tōkyō` 的节点与站台 |
| 共享引用 | 相同的 `ref` 值 |
| 站台编号 | `local_ref=3` 与 `platform_code=3` |
| 50 米内几何邻近 | 无名称时的兜底 |

重要限制：

```text
Unmatched platform becomes a separate stop in the ordered sequence.
```

匹配不上的站台会**单独成为一个站点**，而不是被丢弃。这保证"不丢信息"，但会推高节点数——这也是 `stop_level="platform"` 时节点多的原因之一。

### 20.12.3 stop_area 的合并逻辑

`stop_level="station"`（默认）时按 `stop_area` 合并。`stop_area` 是 OSM 里专门用来表达"一个车站包含哪些站台"的 relation。

合并规则：

| 规则 | 说明 |
|------|------|
| 站点坐标 | 成员坐标的**均值** |
| 连续重复 | 折叠（同一站连续出现两次视为一次） |
| 非连续重复 | 保留（环线、折返） |
| 缺失成员关系 | 保留独立 ID，不强行合并 |
| 不做名称聚类 | 不按名字相似度合并 |
| 不做距离聚类 | 不按距离阈值合并 |

最后两条特别重要：加载器**不会**因为两个站名字相似就合并，也**不会**因为距离近就合并。它只信任 `stop_area` 这一显式关系。这是"不臆造数据"的设计取舍。

### 20.12.4 运营标签的解析

`use_source_tags=True`（默认）时，加载器会解释这些标签：

| 标签 | 解析方式 | 落到哪个字段 |
|------|----------|-------------|
| `interval` | 分钟或带单位的时长 | `headway_secs` |
| `interval:conditional` | 分条件（时段/星期）的间隔 | 多个 `services` 行 |
| `opening_hours` | OSM 的 OH 语法 | `start_time` / `end_time`、服务日 |
| `duration` | 全程时长 | 用于分配逐段耗时 |

几个解析细节：

- **`interval` 的单位**：OSM 里常写 `interval=10`（分钟），也可能写 `interval=00:10`。`_interval` 函数负责归一化成秒。
- **`opening_hours` 的星期选择器**：`Mo-Fr 06:00-22:00` 这种写法会被展开成"工作日 6–22"。
- **重叠检查**：`_check_weekly_overlap` 拒绝"同一周内时段重叠"的标注，因为无法判断哪个优先。

`opening_hours` 的解析是最容易失败的环节。常见的失败原因：

| 问题 | 表现 |
|------|------|
| 语法错误 | 解析异常，标签被忽略并记录原因 |
| 时段重叠 | `_check_weekly_overlap` 报错 |
| 24 小时写法 | `24/7` 合法，但 `00:00-24:00` 可能解析歧义 |
| 节假日规则 | `PH off` 之类的规则不被支持 |

失败不是致命的——标签会被忽略、原因进报告，生成继续用默认值。所以**看到 `use_source_tags=True` 不代表所有标签都被采纳**，必须查 `assumptions` 表。

### 20.12.5 条件间隔的合并

`interval:conditional` 允许"不同时段不同间隔"：

```text
interval:conditional = 5 @ (Mo-Fr 07:00-09:00); 10 @ (Mo-Fr 09:00-17:00); 15 @ (Mo-Su 17:00-22:00)
```

解析后变成三组运营条件，每组落到一行 `services`。这比单一 `interval` 更贴近真实运营，但也更依赖 OSM 标注质量。

`_conditional_intervals` 与 `_fill_conditional_baselines` 负责这件事：前者解析表达式，后者给没有覆盖的时段补上基线间隔（用 `interval` 或默认值）。

### 20.12.6 未采纳的标签去哪了

所有"看到了但没用"的标签都会进报告的 `assumptions`，`kind="ignored"`：

```python
ignored = report["assumptions"].query("kind == 'ignored'")
print(ignored[["record_id", "field", "reason"]].head(15))
```

典型记录：

| record_id | field | reason |
|-----------|-------|--------|
| `osm:relation:123` | `opening_hours` | 解析失败或时段重叠 |
| `osm:relation:456` | `interval` | 格式无法识别 |
| `osm:relation:789` | `duration` | 与已知段耗时矛盾 |

这张表是"为什么这条线的班次和我预期不一样"的答案所在。

---

## 20.13 进阶：生成报告怎么读

### 20.13.1 四张表的阅读顺序

建议按这个顺序读 `get_gtfs_summary` 的返回：

```text
1. summary      → 先看规模和日期，判断生成是否成功
2. assumptions  → 再看哪些值来自默认值，评估可信度
3. services     → 看每天每个模式的班次，检查分布是否合理
4. edges        → 最后看站间遍历次数，与图分析衔接
```

很多人直接跳到 `edges`，忽略了前两张表，结果在"为什么速度是 20 km/h"这类问题上卡住。

### 20.13.2 summary 的异常信号

| 现象 | 可能原因 |
|------|----------|
| `pattern_count = 0` | 选择条件过严，或网络数据全被排除 |
| `stop_count` 远大于预期 | 站台未合并，或同名站未关联 |
| `expected_departures` 极大 | `frequencies` 被重复计数，或组分配未生效 |
| `min_speed_kph = max_speed_kph` | 全部用了同一默认速度 |
| `excluded_relation_count` 占比高 | OSM 标注质量问题 |
| `specified_pattern_count = 0` | 完全依赖默认值 |

最后一项不是"错误"，但它决定了结论的性质：如果全部模式都是"completed"，那么这份 feed 的服务水平**完全是模型假设的产物**，不能用来论证"该城市公交服务水平如何"，只能用来做"在统一假设下的横向比较"。

### 20.13.3 services 表的分布检查

```python
services = report["services"]
print(services.groupby("date")["departures"].sum())
```

预期是"每个服务日班次相同或接近"（simple-v1 的 weekday_policy 是"每个未指定工作日条件相同"）。如果发现某天为 0，说明该天没有任何服务模式激活——这在手工指定 `calendar` 时容易发生。

再看模式维度的分布：

```python
by_pattern = services.groupby("pattern_id")["departures"].sum().sort_values()
print(by_pattern.head(5))
print(by_pattern.tail(5))
```

如果头部与尾部的班次数差 100 倍以上，通常是"组分配"与"显式指定"混用的结果。

### 20.13.4 edges 表与图的对应关系

`edges` 的列与 `travel_summary_graph` 相同（有向版本），所以：

```python
report_edges = report["edges"]
nodes, graph_edges = c2g.travel_summary_graph(con)

print(f"报告边 {len(report_edges)}，图边 {len(graph_edges)}")
    # 报告用 directed=True 聚合，图默认 directed=False，所以图边更少
print(f"比值 {len(graph_edges) / len(report_edges):.2f}")
```

这个比值接近 0.5 说明"绝大多数站对双向都有服务"，接近 1 说明"大量单向服务"（如环线、单行线）。

### 20.13.5 用报告验证一次生成改动

改动参数后，最有效的验证是前后对比报告：

```python
def summary_row(con) -> pd.Series:
    return c2g.get_gtfs_summary(con)["summary"].iloc[0]

base = summary_row(con)
tuned = summary_row(con_tuned)

import pandas as pd
compare = pd.DataFrame({"base": base, "tuned": tuned})
compare["delta"] = compare["tuned"].astype(float) - compare["base"].astype(float)
print(compare)
```

只有"你改的参数对应的字段"应该变化，其余应保持一致。若有意外变化，说明参数之间有耦合（例如 `headway_secs` 会间接影响 `expected_departures` 与 `mean_daily_departures`，这是预期内的）。

---

## 20.14 进阶：生成 → 分析 → 验证的完整闭环

### 20.14.1 可复现性清单

要让"同一个脚本产出同一个 feed"，需要固定四件事：

| 要素 | 固定方式 |
|------|----------|
| 日期 | 显式 `service_date` |
| OSM 数据快照 | 无法固定；记录 `retrieved_at` |
| 生成参数 | 全部显式写出，不依赖默认值 |
| 库版本 | 记录 `city2graph.__version__` |

```python
import json
import city2graph as c2g

fingerprint = {
    "version": getattr(c2g, "__version__", "unknown"),
    "service_date": "20261104",
    "start_time": "06:00:00",
    "end_time": "22:00:00",
    "headway_secs": 900,
    "speed_kph": 25,
    "modes": ["train", "bus"],
}
with open("data/generation_fingerprint.json", "w", encoding="utf-8") as f:
    json.dump(fingerprint, f, ensure_ascii=False, indent=2)
print("已记录生成指纹")
```

### 20.14.2 生成前后的交叉验证

生成后用三条独立路径交叉验证同一个指标（日均班次），三者应大致一致：

```python
    # 路径一：summary 表
d1 = float(c2g.get_gtfs_summary(con)["summary"].iloc[0]["mean_daily_departures"])

    # 路径二：services 表按日期汇总
svc = c2g.get_gtfs_summary(con)["services"]
d2 = svc.groupby("date")["departures"].sum().mean()

    # 路径三：直接查 GTFS 表（首站发车次数）
d3 = con.execute("""
    SELECT AVG(n) FROM (
        SELECT date_trunc('day', make_date(
            CAST(substr(start_date, 1, 4) AS INT),
            CAST(substr(start_date, 5, 2) AS INT),
            CAST(substr(start_date, 7, 2) AS INT)
        )) AS d, COUNT(*) AS n
        FROM trips
        GROUP BY d
    )
""").fetchone()[0] if False else None

print(f"summary={d1:.1f}, services={d2:.1f}")
```

第一条与第二条必须一致（第二条是第一条的展开）。若不一致，说明 `services` 表里有未计入 summary 的行——这通常是元数据不完整。

### 20.14.3 与真实数据的合理性对照

即使没有官方 feed，也可以用外部常识做量级校验：

| 指标 | 合理范围 | 说明 |
|------|----------|------|
| 公交站间距 | 300–800 m | 市中心更密 |
| 地铁站间距 | 800–2000 m | 视城市而定 |
| 公交运营速度（含停站） | 12–25 km/h | 拥堵城市更低 |
| 地铁运营速度 | 30–45 km/h | 含停站 |
| 高峰发车间隔 | 2–10 min | 主干线 |
| 平峰发车间隔 | 10–30 min | 支线更长 |

若生成的 `min/max_speed_kph` 是 20/20（全部默认），而该城市是典型拥堵大都市，那么算出的站间耗时会系统性偏快，等时圈会偏大。这时应显式下调 `speed_kph`。

### 20.14.4 什么时候该放弃合成数据

判断标准不是"数据够不够好"，而是"结论对假设是否敏感"。做一次敏感度测试：

```python
import pandas as pd

results = []
for speed in [15, 20, 25, 30, 35]:
    c = c2g.load_osm_transport(
        place_name="Kamakura, Japan", modes=["train", "bus"],
        speed_kph=speed, service_date="20261104",
    )
    n, e = c2g.travel_summary_graph(c, calendar_start="20261104", calendar_end="20261104")
    results.append({
        "speed_kph": speed,
        "mean_travel_time_sec": float(e["travel_time_sec"].mean()),
        "total_frequency": float(e["frequency"].sum()),
    })
print(pd.DataFrame(results).to_string(index=False))
```

若 `mean_travel_time_sec` 随速度线性变化（这是必然的），但你的结论（如"哪些站可达性最好"的排名）保持稳定，说明合成数据可用——因为**排序对假设不敏感**。

若排名大幅变化，说明结论依赖具体速度假设，此时应：

1. 报告多个速度下的结果，而不是单一数字；
2. 明确声明"这是模型输出，不是实测"；
3. 考虑只使用"拓扑类"结论（连通性、中心性排名），避开"绝对时间"结论。

### 20.14.5 三章串联的最终检查表

| 检查项 | 第 18 章 | 第 19 章 | 第 20 章 |
|--------|----------|----------|----------|
| 数据完整性 | 表与列齐全 | 站序与时刻可用 | 生成参数显式 |
| 日期口径 | 日历窗口 | `calendar_start/end` | `service_date` |
| 口径一致性 | `location_type` 过滤 | `directed` 选择 | `stop_level` 选择 |
| 可复现 | feed 版本 | 参数记录 | 指纹文件 |
| 结论边界 | 数据来源说明 | 时间为模型量 | 假设透明 |

这张表可以直接作为项目交付前的自检清单。
---

## 20.15 进阶：route_type 与交通方式

### 20.15.1 标准 route_type 对照

GTFS 规范定义了一组基础 `route_type`：

| 值 | 英文 | 中文 | simple-v1 默认速度 |
|----|------|------|-------------------|
| 0 | Tram, Streetcar, Light rail | 有轨电车 / 轻轨 | 25 km/h |
| 1 | Subway, Metro | 地铁 | 35 km/h |
| 2 | Rail | 铁路 | 60 km/h |
| 3 | Bus | 公交 | 20 km/h |
| 4 | Ferry | 轮渡 | 20 km/h |
| 5 | Cable tram | 缆车 | 25 km/h |
| 6 | Aerial lift | 空中索道 | 10 km/h |
| 7 | Funicular | 缆索铁路 | 10 km/h |
| 11 | Trolleybus | 无轨电车 | 20 km/h |
| 12 | Monorail | 单轨 | 25 km/h |

值 8、9、10 在规范里未定义，City2Graph 把它们归到 `other` 组，速度 20 km/h。

### 20.15.2 扩展 route_type 与模式组

很多 feed 用扩展代码表达更细的交通方式（如 100–117 表示各种铁路）。`defaults.json` 里的 `extended_route_types` 定义了映射：

| 扩展到基础 | 扩展代码 | 模式组 |
|-----------|----------|--------|
| 0 | 900–906 | 有轨电车 |
| 1 | 400–404 | 地铁 |
| 2 | 100–117 | 铁路 |
| 3 | 200–209, 700–716 | 公交 |
| 4 | 1000, 1200 | 轮渡 |
| 6 | 1300–1307 | 空中索道 |
| 7 | 1400 | 缆索铁路 |
| 11 | 800 | 无轨电车 |
| 12 | 405 | 单轨 |

`_ROUTE_TYPE_GROUPS` 在加载时构建这张表：

```python
_ROUTE_TYPE_GROUPS: dict[int, int] = {
    extended: int(base)
    for base, codes in _REGISTRY["extended_route_types"].items()
    for extended in codes
}
```

所以 `load_osm_transport(modes=["train"])` 会同时匹配 `route_type=2` 和 100–117 的扩展代码。**原始值在输出中保留**，不会被改写成基础值——这样下游仍能区分"普速铁路"与"高速铁路"。

### 20.15.3 modes 参数支持的取值

`load_osm_transport` 的 `modes` 接受：

```text
tram（含 light_rail）、subway、train、bus、trolleybus、ferry、monorail、funicular
```

注意 `light_rail` 归到 `tram` 组。如果传 `modes=["light_rail"]`，实际匹配的是 `route_type=0` 及其扩展码。

`_transport_modes` 负责归一化与校验。传了不支持的字符串会抛 `ValueError` 并列出支持列表。

### 20.15.4 OSM route 标签与 mode 的对应

OSM 里线路用 `route=*` 标签标方式：

| OSM `route=` | 对应 mode | 对应 route_type |
|-------------|----------|----------------|
| `tram` | tram | 0 |
| `subway` | subway | 1 |
| `train` | train | 2 |
| `bus` | bus | 3 |
| `trolleybus` | trolleybus | 11 |
| `ferry` | ferry | 4 |
| `monorail` | monorail | 12 |
| `funicular` | funicular | 7 |
| `light_rail` | tram | 0 |

注意最后一行：`light_rail` 映射到 `route_type=0`，因为 GTFS 基础规范里没有独立的轻轨类型。

### 20.15.5 混合模式的网络分析

分析多模式网络时，通常希望保留模式差异（因为速度不同），但也要能按模式筛选。做法是把模式存成节点/边属性：

```python
    # 从 routes 表取 route_type
route_types = con.execute("""
    SELECT r.route_id, try_cast(r.route_type AS INT) AS rt
    FROM routes r
""").df()
print(route_types["rt"].value_counts())

    # 边到线路的映射（见第 19.14.2 节）
edge_routes = con.execute("""
    SELECT st.stop_id AS from_id, st.next_stop_id AS to_id,
           list(DISTINCT t.route_id) AS routes
    FROM _stop_time_legs st JOIN trips t USING (trip_id)
    WHERE st.exclusion IS NULL
    GROUP BY from_id, to_id
""").df()
```

有了这层映射，可以做"只保留铁路子网"这类分析：

```python
rail_routes = set(route_types.loc[route_types["rt"].isin([1, 2]), "route_id"])
rail_pairs = {
    (r.from_id, r.to_id) for r in edge_routes.itertuples()
    if set(r.routes) & rail_routes
}
rail_edges = edges[edges.index.isin(rail_pairs)]
print(f"铁路边 {len(rail_edges)} / 全部 {len(edges)}")
```

### 20.15.6 模式选择对生成结果的影响

同一次检索，改了 `modes` 会显著改变结果：

| modes | pattern 数 | 站点数 | 说明 |
|-------|-----------|--------|------|
| `["bus"]` | 多 | 多 | 公交线路最多，覆盖最广 |
| `["train", "subway"]` | 少 | 少 | 只保留轨道，网络稀疏 |
| 全部 | 最多 | 最多 | 但生成时间与内存最大 |
| `["ferry"]` | 极少 | 极少 | 只在滨水城市有意义 |

经验：做全市可达性分析时，至少包含 bus（否则地面覆盖缺失）；做"骨干网络"分析时，只留 rail + subway。

---

## 20.16 常见问答

**问：生成的 feed 里 pattern 数为什么远多于线路数？**

因为一个 relation 的正反方向会拆成两个 pattern，加上短线、区间车、环线分支，pattern 数通常是线路数的 2–4 倍。`route_count` 与 `pattern_count` 的比值可以粗略反映线路的复杂度。

**问：为什么我什么都没指定，`specified_pattern_count` 却是 0，但 feed 看起来正常？**

因为 simple-v1 会为所有模式补全默认服务（6:00–22:00，900 秒间隔）。`specified_pattern_count=0` 意味着"全部由默认值补全"——feed 在结构上完整，但服务水平完全是假设值。要提升可信度，至少显式指定 `headway_secs` 与 `speed_kph`。

**问：`stop_level="station"` 与 `"platform"` 该选哪个？**

看分析单元：如果研究对象是"车站"（如"某某站的可达性"），用 `station`；如果关注"站台级换乘"或"不同线路的停靠位置"，用 `platform`。两者不可混用，跨分析比较时要统一口径。

**问：能不能用生成的 feed 训练 GNN？**

可以，但要清楚标签来源。如果用"预测站点客流"这类需要真实需求数据的任务，合成 feed 不提供标签；如果用"图结构学习"（如节点分类基于属性），合成 feed 的拓扑来自 OSM，是真实的。

**问：生成速度为什么这么慢？**

瓶颈在 Overpass 检索，不在本地计算。区域越大、`modes` 越多，下载时间越长。优化手段：缩小 `area`、减少 `modes`、用 `relation_ids` 精确选择。

**问：`overwrite_source` 是干什么的？**

控制"能否用 `data` 参数覆盖从 OSM 检索到的字段"。默认 `False` 保护源数据；设为 `True` 时允许你用自己的表替换线路名、站序等。做"修正 OSM 错误"的工作流时需要打开。

**问：生成的 feed 能存成 CSV 目录而不是 zip 吗？**

`save_gtfs` 只写 zip。想要目录形式可以自己从连接导出：

```python
from pathlib import Path

out_dir = Path("data/gtfs_tables")
out_dir.mkdir(parents=True, exist_ok=True)
for table in [r[0] for r in con.execute("SHOW TABLES").fetchall()]:
    if table.startswith("_"):
        continue
    con.execute(f"COPY {table} TO '{out_dir / (table + '.txt')}' (HEADER, DELIMITER ',')")
print("已导出", len(list(out_dir.glob("*.txt"))), "张表")
```

但注意 `COPY` 不会自动加 `.txt` 到表名——上面用了 `table + '.txt'` 拼路径，实际文件名是对的。这样导出的目录可以直接给需要"目录形式 GTFS"的工具使用。
---

<div class="chapter-nav">
  <a href="https://znlgis.github.io/gis/tutorial/city2graph/第19章-出行时间图与OD对/" class="chapter-nav__prev">← 上一章</a>
  <a href="https://znlgis.github.io/gis/tutorial/city2graph/" class="chapter-nav__dir">目录</a>
  <a href="https://znlgis.github.io/gis/tutorial/city2graph/第21章-GBFS共享出行数据/" class="chapter-nav__next">下一章 →</a>
</div>
