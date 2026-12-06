---
layout: default
title: 第21章 GBFS共享出行数据
---

# 第21章 GBFS共享出行数据

> 本章讲解如何用 `city2graph.load_gbfs()` 把 GBFS（General Bikeshare Feed Specification，通用共享出行数据规范）的 JSON 快照读进 DuckDB，如何读懂它落成的每一张表与字段，以及如何把这些点数据接到街道网络、公交网络与可达性计算中。GBFS 与 GTFS 的关系是本章的主线：GTFS 描述计划中的班次，GBFS 描述此刻的供给。

## 21.1 本章导读

### 21.1.1 为什么共享出行数据要单独成章

GTFS 解决的是"一条线路在什么时刻停靠哪些站"，它的数据模型围绕**时刻表**展开：trip、stop_time、calendar 层层嵌套，最终能导出 OD 对与出行时间图。共享单车、共享电动滑板车的问题不一样。运营方给出的是**某一时刻的车辆分布**：某站点现在有几辆车、几个空桩，某辆无桩车此刻停在哪个坐标。

这两种数据在 City2Graph 里对应两类完全不同的下游用法：

| 数据 | 时间语义 | 能回答的问题 | 不能回答的问题 |
| --- | --- | --- | --- |
| GTFS | 计划 + 日历 | 从 A 到 B 要多久、换乘几次、班次密度 | 此刻某站是否还有车 |
| GBFS | 瞬时快照 | 此刻哪里缺车、哪里满桩、车辆如何分布 | 一次骑行从哪到哪、骑了多久 |

把这条差异记住，可以避免一大类建模错误：**GBFS 里没有行程记录**。想分析骑行 OD，必须另找运营方披露的 trip 数据、城市开放数据平台的历史快照，或者自建抓取档案；`load_gbfs` 只负责把快照结构化，不做行程推断。

### 21.1.2 本章目标

读完本章应当能做到：

1. 说清 GBFS 的文件组织方式、自动发现机制（`gbfs.json`）与主要版本差异；
2. 用一行代码把本地 GBFS 目录加载成 DuckDB 连接，并用 SQL 检查表结构与字段；
3. 解释 `load_gbfs` 的六个落表规则（行来源、表名、类型、几何列、覆盖行为、失败跳过），从而预判任何一份真实 feed 会被读成什么样；
4. 把站点表、车辆状态表转换成 `GeoDataFrame`，完成投影、空间连接、与街道/公交图拼装；
5. 用 `bridge_nodes`、`network_costs`、`create_isochrone` 等真实 API 把共享出行数据纳入网络分析。

### 21.1.3 前置知识

| 章节 | 需要的能力 | 在本章的使用位置 |
| --- | --- | --- |
| [第04章 数据模型与GeoDataFrame契约](https://znlgis.github.io/gis/tutorial/city2graph/第04章-数据模型与GeoDataFrame契约/) | 节点/边 GeoDataFrame 的索引约定 | 21.5、21.7 |
| [第06章 图转换与NetworkX互操作](https://znlgis.github.io/gis/tutorial/city2graph/第06章-图转换与NetworkX互操作/) | `gdf_to_nx` / `nx_to_gdf` | 21.7 |
| [第15章 桥接节点与节点分组](https://znlgis.github.io/gis/tutorial/city2graph/第15章-桥接节点与节点分组/) | `bridge_nodes` 的语义 | 21.5.3 |
| [第23章 网络距离与成本计算](https://znlgis.github.io/gis/tutorial/city2graph/第23章-网络距离与成本计算/) | `network_costs` 的参数 | 21.7.2 |
| [第24章 等时圈与可达性分析](https://znlgis.github.io/gis/tutorial/city2graph/第24章-等时圈与可达性分析/) | `create_isochrone` | 21.7.4 |

依赖的第三方库为 `duckdb`、`geopandas`、`pandas`、`shapely`；`load_gbfs` 会执行 `INSTALL spatial; LOAD spatial;`，因此首次运行需要能取到 DuckDB 的 spatial 扩展（详见 21.3.6）。

## 21.2 GBFS 规范速览

### 21.2.1 规范的定位

GBFS 由北美共享单车与共享出行行业组织维护（规范站点 <https://gbfs.org/>），目标是让不同运营方用**同一套 JSON 字段**发布实时供给信息。它的设计原则有三条，直接决定了 `load_gbfs` 的实现方式：

- **按文件分片**：每个文件只描述一类实体（站点、车辆、车型、计费方案等），互不嵌套；
- **外层统一包装**：所有文件都是 `{"last_updated": ..., "ttl": ..., "version": ..., "data": {...}}`，真正的内容在 `data` 里；
- **自描述入口**：`gbfs.json` 列出该系统当前可用的全部文件及其 URL。

第三条意味着：你可以只下载需要的文件。做站点供需分析时，`system_hours.json`、`system_alerts.json` 基本用不上；做电动化率分析时，`vehicle_types.json` 才是关键。

### 21.2.2 版本演进

GBFS 经历过三次较大变化，读老 feed 时必须先确认版本：

| 版本 | 关键变化 | 对建模的影响 |
| --- | --- | --- |
| v1.x | `station_information.json` + `station_status.json` + `free_bike_status.json` 三件套；状态字段叫 `num_bikes_available` | 只能分析有桩系统 |
| v2.0 / v2.1 | 引入 `vehicle_types.json`，把单车泛化为车辆；新增 `vehicle_status` 的雏形 | 滑板车、助力车可以与单车共存 |
| v2.2 / v2.3 | `station_status` 增加 `num_vehicles_available`、`vehicle_types_available`；`num_bikes_available` 逐步废弃 | 同一字段名在不同版本含义不同，跨城市合并前必须对齐 |
| v3.0 | `free_bike_status.json` 更名为 `vehicle_status.json`，`bikes` 数组改为 `vehicles`，`bike_id` 改为 `vehicle_id` | 无桩数据的键名变了 |

`load_gbfs` 对这两代键名都做了兼容：它在 `data` 里依次寻找 `stations`、`bikes`、`vehicles`、`vehicle_types`、`feeds` 五个键，命中哪个就用哪个作为行集合。因此 v2 的 `bikes` 与 v3 的 `vehicles` 都会各自落成一张表，表名分别来自文件名 `free_bike_status` / `vehicle_status`。

### 21.2.3 自动发现文件

`gbfs.json` 是整个 feed 的目录页，长这样：

```json
{
  "last_updated": "2026-03-01T08:00:00Z",
  "ttl": 60,
  "version": "2.3",
  "data": {
    "en": {
      "feeds": [
        {"name": "station_information", "url": "https://example.org/gbfs/station_information.json"},
        {"name": "station_status", "url": "https://example.org/gbfs/station_status.json"},
        {"name": "vehicle_types", "url": "https://example.org/gbfs/vehicle_types.json"}
      ]
    }
  }
}
```

注意 `data` 下还有一层语言代码（`en`），这是 v2 相对 v1 的结构变化之一。`load_gbfs` 的键名匹配只找 `data` 的顶层键，所以**这份文件在 v2 的这种嵌套结构下不会产生行**——`data` 里没有顶层 `feeds`，函数会退化成把整个 `data` 当一行，于是落成一张只有 `en` 列的宽表。这不是缺陷，而是离线按文件名读盘的必然结果：`gbfs.json` 里的 URL 只有联网抓取时才有意义，本地目录导入时它基本是元数据。

### 21.2.4 文件清单与落表结果

下表把常见 GBFS 文件、其 `data` 下的键、以及 `load_gbfs` 实际生成的表整理在一起。表名规则是文件名去掉 `.json`、把连字符换成下划线、整体小写：

| 文件名 | `data` 下的键 | 生成表名 | 行数 | 是否有点几何 |
| --- | --- | --- | --- | --- |
| `station_information.json` | `stations` | `station_information` | 每站一行 | 是（有 `lat`/`lon`） |
| `station_status.json` | `stations` | `station_status` | 每站一行 | 通常是（若含 `lat`/`lon`） |
| `free_bike_status.json`（v2） | `bikes` | `free_bike_status` | 每车一行 | 是 |
| `vehicle_status.json`（v3） | `vehicles` | `vehicle_status` | 每车一行 | 是 |
| `vehicle_types.json` | `vehicle_types` | `vehicle_types` | 每车型一行 | 否 |
| `system_information.json` | 无上述键 | `system_information` | 1 行 | 否 |
| `system_pricing_plans.json` | `plans` | `system_pricing_plans` | **1 行**（整份 `data`） | 否 |
| `system_regions.json` | `regions` | `system_regions` | **1 行** | 否 |
| `system_hours.json` | `rental_hours` | `system_hours` | **1 行** | 否 |
| `geofencing_zones.json` | `geofencing_zones`（GeoJSON） | 常常不生成 | —— | —— |
| `gbfs.json` | `feeds` | `gbfs`（仅当 `feeds` 在 `data` 顶层） | 每文件一行 | 否 |

三个反直觉之处需要特别记住：

1. **`station_status` 也可能有点几何**。几何列的条件只看表里是否同时有 `lat` 与 `lon` 两列，与表语义无关。GBFS 规范允许 `station_status` 携带坐标，许多运营方也确实这么发；此时它也会有 `geometry` 列。
2. **`system_pricing_plans`、`system_regions` 不会展开成行**。键名白名单里没有 `plans`、`regions`，函数只能把整个 `data` 当成一行。想要每方案一行，必须自己 `json.load` 后手动建表。
3. **`geofencing_zones` 是 GeoJSON 的 `FeatureCollection`**，塞进 `pandas.DataFrame([data])` 后单元格里是嵌套 dict，DuckDB 建表时抛 `duckdb.Error`，被异常捕获后跳过——表不存在，也不影响其它文件。

### 21.2.5 有桩系统的两个核心文件

有桩（station-based）系统的全部分析都围绕两张表。`station_information.json` 是**静态台账**：

```json
{
  "data": {
    "stations": [
      {"station_id": "S001", "name": "City Hall", "lat": 51.5055, "lon": -0.0910,
       "capacity": 24, "is_virtual_station": false}
    ]
  }
}
```

`station_status.json` 是**动态快照**，字段随版本变化：

```json
{
  "data": {
    "stations": [
      {"station_id": "S001", "is_installed": 1, "is_renting": 1, "is_returning": 1,
       "last_reported": 1772352000, "num_vehicles_available": 3,
       "num_docks_available": 21, "num_vehicles_disabled": 0,
       "num_docks_disabled": 0,
       "vehicle_types_available": [{"vehicle_type_id": "bike", "count": 3}]}
    ]
  }
}
```

| 字段 | 所属文件 | 类型 | 含义 |
| --- | --- | --- | --- |
| `station_id` | 两者 | string | 站点唯一标识，**唯一可用的连接键** |
| `name` | information | string | 展示名，可能重复，不可当键 |
| `lat` / `lon` | 两者 | number | WGS84 经纬度（注意 x=lon、y=lat） |
| `capacity` | information | int | 桩位总数（v3 用 `vehicle_capacity`） |
| `is_installed` | status | 0/1 | 是否已建站 |
| `is_renting` | status | 0/1 | 是否可借车 |
| `is_returning` | status | 0/1 | 是否可还车 |
| `last_reported` | status | epoch 秒 | 该站状态的采集时刻 |
| `num_vehicles_available` | status | int | 可借车辆数（旧名 `num_bikes_available`） |
| `num_docks_available` | status | int | 可还空桩数 |
| `num_vehicles_disabled` | status | int | 故障车辆数 |
| `vehicle_types_available` | status | array | 分车型的可借数量，通常是嵌套结构 |

`vehicle_types_available` 这类嵌套数组是 GBFS 里最容易踩坑的字段：`pd.DataFrame(rows)` 会把它原样保留为 object 列，DuckDB 建表时通常存成字符串（表现为 Python 列表的文本形式）或直接报类型错误。想做分车型统计，必须在加载前把该字段展平，或者事后再解析字符串。

### 21.2.6 无桩系统的文件

无桩（dockless）系统用 `free_bike_status.json`（v3 为 `vehicle_status.json`）描述每辆车：

```json
{
  "data": {
    "bikes": [
      {"bike_id": "B-1001", "lat": 51.5061, "lon": -0.0902, "is_reserved": 0,
       "is_disabled": 0, "vehicle_type_id": "ebike", "last_reported": 1772352000}
    ]
  }
}
```

| 字段 | 含义 |
| --- | --- |
| `bike_id` / `vehicle_id` | 车辆唯一标识 |
| `lat` / `lon` | 车辆此刻停放位置 |
| `is_reserved` | 是否已被预约（1 表示不可租） |
| `is_disabled` | 是否故障/不可用 |
| `vehicle_type_id` | 车型外键，指向 `vehicle_types.vehicle_type_id` |

`vehicle_types.json` 提供车型字典：

| 字段 | 取值 | 说明 |
| --- | --- | --- |
| `vehicle_type_id` | string | 车型主键 |
| `form_factor` | `bicycle` / `scooter` / `moped` / `car` / `other` | 车辆形态 |
| `propulsion_type` | `human` / `electric` / `electric_assist` / `combustion` | 动力类型 |
| `max_range_meters` | number | 满电/满油续航 |

### 21.2.7 快照语义带来的三条硬约束

1. **无历史**：GBFS 的 `last_updated`/`ttl` 只说明这份快照多新，不提供时间序列。做供需时序分析必须自己按周期抓取并落盘，再用 `load_gbfs` 逐目录加载。
2. **无行程**：车辆位置是停放点，不是起点-终点对。任何 OD 结论都需要额外数据源。
3. **单位是度**：`lat`/`lon` 永远是 WGS84 角度。所有距离、缓冲、等时圈计算前必须先投影到米制 CRS（如 UTM 分带、`EPSG:3857` 或国家级投影），否则 `buffer(500)` 的含义是 500 度。

## 21.3 load_gbfs API 详解

### 21.3.1 函数签名

`load_gbfs` 是 `city2graph.transportation` 模块的公开函数，并通过 `__init__.py` 的通配导入暴露到顶层，因此 `c2g.load_gbfs` 与 `city2graph.transportation.load_gbfs` 是同一个对象。

```python
def load_gbfs(path: str | Path) -> duckdb.DuckDBPyConnection:
    """Load GBFS JSON feeds from a directory into an in-memory DuckDB database."""
```

### 21.3.2 参数

| 参数 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `path` | `str` 或 `pathlib.Path` | 无（必填） | 存放 GBFS JSON 文件的**目录**。函数用 `Path(path).rglob("*.json")` **递归**扫描其下所有子目录 |

函数没有 `include_`、`version`、`encoding` 之类的开关，行为完全由目录内容决定。这一点与 `load_gtfs(path, *, include_metadata=True)` 明显不同：GTFS 是 zip 归档、有元数据；GBFS 是散落的 JSON、没有元数据。

### 21.3.3 内部处理流程

把源码（`city2graph/transportation.py` 第 564-642 行）按顺序拆成若干步，是理解后续所有异常表现的关键：

```text
load_gbfs(path)
 1. con = duckdb.connect(":memory:")            # 每个调用一个全新内存库
 2. con.execute("INSTALL spatial; LOAD spatial;")
 3. for file_path in Path(path).rglob("*.json"):
      a. json.load(file)                        # 失败 -> 记日志、continue
      b. data = raw.get("data")                 # 不是 dict -> 记警告、continue
      c. rows = data[stations|bikes|vehicles|vehicle_types|feeds] 否则 [data]
      d. rows 为空 -> continue
      e. table_name = stem.replace("-","_").lower()
      f. con.register("_gbfs_tmp", pd.DataFrame(rows))
         CREATE OR REPLACE TABLE {table_name} AS SELECT * FROM _gbfs_tmp
         失败 -> 记日志、continue；收尾 unregister
 4. 没有任何文件成功 -> 记 warning、返回空库
 5. tables = sorted(所有表名)
 6. 逐表 PRAGMA table_info，若同时含 lat 与 lon ->
      ALTER TABLE ADD COLUMN geometry GEOMETRY;
      UPDATE ... SET geometry = ST_Point(lon, lat)
      WHERE try_cast(lon AS DOUBLE) IS NOT NULL AND try_cast(lat AS DOUBLE) IS NOT NULL
 7. logger.info("GBFS loaded: ...")
 8. return con                                  # 连接由调用方负责关闭
```

逐步解释其中几个容易被忽略的细节：

- **第 2 步在 try 之外**：`INSTALL spatial; LOAD spatial;` 失败会直接抛异常，整个函数不会返回。这与坏文件被跳过的宽容策略形成对比——扩展问题必须提前解决。
- **第 3f 步用 `CREATE OR REPLACE`**：同名表后写覆盖先写。由于扫描是递归的，如果 `gbfs/` 与 `gbfs/2026-03-01/` 下都有 `station_status.json`，谁最后被遍历到谁生效，而且**遍历顺序由文件系统决定**，不可依赖。需要多期快照时，请把它们放在不同父目录并分别调用 `load_gbfs`。
- **第 3f 步走 pandas**：`pd.DataFrame(rows)` 决定了列类型。Python `int` 变成 `BIGINT`，`float` 变成 `DOUBLE`，混入 `None` 的数值列变成 `DOUBLE`，字符串变成 `VARCHAR`，嵌套 dict/list 通常是 `VARCHAR` 或直接失败。**所以 GBFS 落表后的类型是由数据推断的，不是由规范规定的。**
- **第 6 步只加几何、不改类型**：`lat`/`lon` 若是字符串，几何仍能生成（`try_cast` 兜底），但后续 `SUM(capacity)`、`AVG(num_docks_available)` 之类聚合可能因为列为字符串而需要显式 `CAST`。
- **表名可能不合法**：表名只做了连字符替换与小写。若文件名含空格、点号、以数字开头（如 `2026-03-01.json` 变成 `2026_03_01`），`CREATE OR REPLACE TABLE 2026_03_01` 会被 DuckDB 解析为数字字面量而报错，该文件被跳过。给自己的快照目录命名时避开这类文件名。

### 21.3.4 表名映射一览

| 实际文件名 | 生成表名 | 备注 |
| --- | --- | --- |
| `station_information.json` | `station_information` | 常见 |
| `station_status.json` | `station_status` | 常见 |
| `free_bike_status.json` | `free_bike_status` | v2 |
| `vehicle_status.json` | `vehicle_status` | v3 |
| `vehicle_types.json` | `vehicle_types` | 车型字典 |
| `system_information.json` | `system_information` | 单行元数据 |
| `system-pricing-plans.json` | `system_pricing_plans` | 连字符会被替换 |
| `GEOfencing-Zones.json` | `geofencing_zones` | 大写会被小写化 |

### 21.3.5 几何列：条件与写法

几何列只在一张表**同时拥有 `lat` 与 `lon` 两列**时创建，SQL 形如：

```sql
ALTER TABLE station_information ADD COLUMN geometry GEOMETRY;
UPDATE station_information
SET geometry = ST_Point(CAST(lon AS DOUBLE), CAST(lat AS DOUBLE))
WHERE try_cast(lon AS DOUBLE) IS NOT NULL
  AND try_cast(lat AS DOUBLE) IS NOT NULL;
```

三个结论：

1. **坐标顺序是 `ST_Point(lon, lat)`**，即 X=经度、Y=纬度，符合 GIS 惯例，但和先说纬度的口语习惯相反。
2. **越界坐标不会报错**：`ST_Point(200, 95)` 依然会生成点，只是这个点在 WGS84 里没有意义。GBFS 规范要求纬度在 -90 到 90、经度在 -180 到 180，但 `load_gbfs` 不做范围校验——对比 `load_gtfs` 里的 `_STOP_GEOMETRY_SQL`，那里明确写了经纬度范围条件。这是两个加载器在健壮性上的真实差异，清洗时请自己加范围过滤。
3. **`geometry` 是 DuckDB 的 `GEOMETRY` 类型**，读出到 pandas 时是 WKB 字节串，需要 `shapely.wkb.loads` 或直接用 `ST_AsText` / `ST_X` / `ST_Y` 取坐标。实践中往往更省事：忽略 `geometry` 列，直接取 `lat`/`lon` 用 GeoPandas 构造点。

### 21.3.6 返回值与 DuckDB 交互

返回的是 `duckdb.DuckDBPyConnection`，一个**内存库连接**（`duckdb.connect(":memory:")`）。要点：

| 事项 | 说明 |
| --- | --- |
| 生命周期 | 调用方负责 `con.close()`；也可用 `with c2g.load_gbfs(path) as con:`，DuckDB 连接支持上下文管理器，退出时自动关闭 |
| 执行方式 | 惰性执行，`con.execute(sql).df()` 才真正物化；`SHOW TABLES` / `PRAGMA table_info(t)` 用于探查 |
| 能否再合并 | 可以。`con.register("other", df)` 把外部表挂进来，或用 `ATTACH` 挂载磁盘库 |
| 与 GTFS 混合 | 不能直接混：`load_gtfs` 返回另一个内存连接。要联查需在同一连接内重新建表，或把两侧都转成 DataFrame / GeoDataFrame 后在 pandas 层合并 |
| 空间扩展 | 已 `LOAD spatial`，因此同一连接上可以直接用 `ST_*` 函数做空间过滤、`ST_AsText` 导出 WKT |

### 21.3.7 失败、日志与静默跳过

`load_gbfs` 的容错粒度是单个文件，且**大多数失败只写日志不抛异常**：

| 情形 | 行为 | 结果 |
| --- | --- | --- |
| 目录不存在 | `rglob` 无结果，`has_files` 为假 | 记 warning，返回**空库**（不是异常） |
| 目录为空 | 同上 | 空库 |
| 某个 JSON 语法错误 | `json.JSONDecodeError` 被捕获 | 记 exception 日志，跳过该文件，其余文件正常 |
| 文件无 `data` 对象 | 记 warning | 跳过 |
| `data` 下无白名单键 | 退化为整份 `data` 一行 | 生成 1 行宽表 |
| 行集合为空数组 | 提前 continue | 跳过 |
| 嵌套结构导致建表失败 | `ValueError` / `duckdb.Error` 被捕获 | 记日志，跳过 |
| `INSTALL spatial` 失败 | **未捕获** | 抛出异常，函数中断 |

因为失败是静默的，**加载后必须自查**：

```python
import logging

import city2graph as c2g

logging.basicConfig(level=logging.INFO)  # 让 GBFS loaded / 跳过原因可见

with c2g.load_gbfs("data/gbfs") as con:
    tables = [row[0] for row in con.execute("SHOW TABLES").fetchall()]
    print(sorted(tables))
    if "station_information" not in tables:
        raise RuntimeError("关键表缺失：请检查文件名是否为 station_information.json")
```

### 21.3.8 与 load_gtfs 的逐项对照

两个加载器经常被一起使用，行为差异值得列成一张表。下表的"GBFS"列来自 `load_gbfs` 源码，"GTFS"列来自 `load_gtfs` 及其内部辅助函数：

| 维度 | `load_gbfs` | `load_gtfs` |
| --- | --- | --- |
| 输入形态 | 目录（递归扫描 `*.json`） | 单个 `.zip` 归档 |
| 文件解析方式 | `json.load` 加 `pandas.DataFrame` | `con.read_csv(..., all_varchar=True)` |
| 表名来源 | 文件名（去扩展名、连字符转下划线、小写） | 归档内 `.txt` 文件名 |
| 列类型 | 由 pandas 推断（数值/字符串/嵌套混合） | 先全部读成字符串，再由后续 SQL 转换 |
| 几何列 | 仅看是否有 `lat` 与 `lon` | 仅对 `stops` 表，且**校验经纬度范围** |
| 坐标顺序 | `ST_Point(lon, lat)` | `ST_Point(stop_lon, stop_lat)`，同样 X 为经度 |
| 元数据恢复 | 无 | 有：`include_metadata=True` 时恢复嵌入的 `city2graph_metadata.json` |
| 同名表处理 | `CREATE OR REPLACE`（后写覆盖） | 每个归档只加载一次，不存在同名冲突 |
| 单文件失败 | 记日志、跳过 | 读归档失败会 `logger.exception` 后**返回空连接** |
| 扩展依赖 | `INSTALL spatial` 在 try 之外，失败即抛异常 | `_ensure_graph_sql_support(con)` 承担同类职责 |
| 时间解析 | 无（`last_reported` 保持原始 epoch 数值） | 注册时间解析 UDF，把 `HH:MM:SS` 转成秒 |

这张表解释了一个常见疑惑：**为什么 GBFS 的数值列有时是字符串，而 GTFS 不会？** 因为 GTFS 全部按 `VARCHAR` 读入后再在 SQL 里 `CAST`，类型是显式控制的；GBFS 交给 pandas 推断，一旦某列在不同文件里类型不一致（例如 `capacity` 有的是 `int` 有的是 `"24"`），整列就退化为 object 类型。

如果要让两者的行为对齐，可在加载 GBFS 前统一数据形状。一个实用的预处理函数：

```python
def normalize_gbfs_rows(rows: list[dict]) -> pd.DataFrame:
    """把 GBFS 行集合统一成显式类型的表，规避 pandas 推断的意外。"""
    df = pd.DataFrame(rows)
    numeric_hints = [
        "capacity", "lat", "lon", "is_installed", "is_renting", "is_returning",
        "num_bikes_available", "num_docks_available", "num_bikes_disabled",
        "num_vehicles_available", "num_docks_disabled",
    ]
    for col in numeric_hints:
        if col in df.columns:
            df[col] = pd.to_numeric(df[col], errors="coerce")
    return df
```

注意 `errors="coerce"`：把无法解析的值变成 `NaN` 而不是抛异常。GBFS 的现实数据里出现空字符串、`"N/A"`、甚至 `"null"` 都很常见，硬转会让整个加载流程在清洗阶段崩掉。

对于嵌套字段（`vehicle_types_available` 这类数组），更彻底的做法是展平成宽表：

```python
def flatten_vehicle_types(rows: list[dict]) -> pd.DataFrame:
    """把 station_status 的 vehicle_types_available 展平成 (station, type, count)。"""
    records = []
    for row in rows:
        for item in row.get("vehicle_types_available") or []:
            records.append({
                "station_id": row.get("station_id"),
                "vehicle_type_id": item.get("vehicle_type_id"),
                "count": item.get("count"),
            })
    return pd.DataFrame(records)
```

展平后可以直接与 `vehicle_types` 关联，得到"某站某车型的可借数量"这张真正的明细表。GBFS 的规范字段越新，嵌套越多；`load_gbfs` 只做摊平到文件级别，字段级别的展开需要使用者自己完成。

## 21.4 完整示例：构造并加载一个 GBFS 目录

### 21.4.1 目录结构

为了可复现，先用纯 Python 写出一套最小但不残缺的 GBFS 目录：

```text
data/gbfs/
├── gbfs.json
├── system_information.json
├── vehicle_types.json
├── station_information.json
├── station_status.json
└── free_bike_status.json
```

### 21.4.2 生成示例 JSON

```python
import json
from pathlib import Path

root = Path("data/gbfs")
root.mkdir(parents=True, exist_ok=True)

def dump(name: str, data: dict) -> None:
    payload = {"last_updated": 1772352000, "ttl": 60, "version": "2.3", "data": data}
    (root / name).write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")

dump("gbfs.json", {
    "en": {"feeds": [
        {"name": "station_information", "url": "https://example.org/station_information.json"},
        {"name": "station_status", "url": "https://example.org/station_status.json"},
    ]}
})

dump("system_information.json", {
    "system_id": "demo-bike",
    "name": "Demo Bike Share",
    "timezone": "Europe/London",
    "language": "en",
})

dump("vehicle_types.json", {
    "vehicle_types": [
        {"vehicle_type_id": "bike", "form_factor": "bicycle", "propulsion_type": "human"},
        {"vehicle_type_id": "ebike", "form_factor": "bicycle",
         "propulsion_type": "electric_assist", "max_range_meters": 45000},
    ]
})

dump("station_information.json", {
    "stations": [
        {"station_id": "S001", "name": "City Hall", "lat": 51.5055, "lon": -0.0910,
         "capacity": 24},
        {"station_id": "S002", "name": "Tower Bridge", "lat": 51.5052, "lon": -0.0754,
         "capacity": 18},
        {"station_id": "S003", "name": "Kings Cross", "lat": 51.5308, "lon": -0.1238,
         "capacity": 30},
    ]
})

dump("station_status.json", {
    "stations": [
        {"station_id": "S001", "is_installed": 1, "is_renting": 1, "is_returning": 1,
         "last_reported": 1772352000, "num_bikes_available": 3,
         "num_docks_available": 21, "num_bikes_disabled": 0},
        {"station_id": "S002", "is_installed": 1, "is_renting": 1, "is_returning": 1,
         "last_reported": 1772352000, "num_bikes_available": 0,
         "num_docks_available": 0, "num_bikes_disabled": 2},
        {"station_id": "S003", "is_installed": 1, "is_renting": 1, "is_returning": 1,
         "last_reported": 1772352000, "num_bikes_available": 18,
         "num_docks_available": 11, "num_bikes_disabled": 1},
    ]
})

dump("free_bike_status.json", {
    "bikes": [
        {"bike_id": "B-1001", "lat": 51.5061, "lon": -0.0902, "is_reserved": 0,
         "is_disabled": 0, "vehicle_type_id": "ebike"},
        {"bike_id": "B-1002", "lat": 51.5063, "lon": -0.0905, "is_reserved": 1,
         "is_disabled": 0, "vehicle_type_id": "bike"},
    ]
})
```

注意两个刻意的坑：`gbfs.json` 用了 v2 的语言嵌套（`data.en.feeds`），`station_status.json` 用的是 v2 旧字段名。它们正好演示 21.3 里讲的行为。

### 21.4.3 加载与自查

```python
import city2graph as c2g

con = c2g.load_gbfs("data/gbfs")

try:
    print(con.execute("SHOW TABLES").df())
    print(con.execute("DESCRIBE station_information").df())
    print(con.execute("SELECT * FROM station_information LIMIT 3").df())
finally:
    con.close()
```

预期看到六张表（`gbfs` 会落成一张只有 `en` 列的宽表），其中 `station_information`、`station_status`、`free_bike_status` 三张都带 `geometry` 列（三者都含 `lat` 与 `lon`），`vehicle_types` 与 `system_information` 不带。

```sql
-- 直接导出一份 WKT，确认坐标顺序
SELECT station_id, ST_AsText(geometry) AS wkt
FROM station_information
ORDER BY station_id;
```

输出形如 `POINT (-0.091 51.5055)`——X 是经度，Y 是纬度。

### 21.4.4 转换成 GeoDataFrame

工程上最稳妥的路径是绕开 DuckDB 的 `GEOMETRY` 列，用 `lat`/`lon` 在 GeoPandas 里重建点，这样 CRS 明确、类型干净：

```python
import geopandas as gpd

def read_points(con, table: str, crs: str = "EPSG:4326") -> gpd.GeoDataFrame:
    df = con.execute(f"SELECT * FROM {table}").df()
    if "lat" not in df.columns or "lon" not in df.columns:
        raise ValueError(f"{table} 没有 lat/lon 列，无法建点")
    geom = gpd.points_from_xy(df["lon"], df["lat"])
    return gpd.GeoDataFrame(df.drop(columns=["geometry"], errors="ignore"),
                            geometry=geom, crs=crs)

stations = read_points(con, "station_information")
status = read_points(con, "station_status")
bikes = read_points(con, "free_bike_status")

# 伦敦用 UTM 30N；换成目标城市对应的分带
stations_m = stations.to_crs("EPSG:32630")
print(stations_m.geometry.x.head(), stations_m.geometry.y.head())
```

如果确实想用 DuckDB 侧的空间函数，可以在同一条连接上完成筛选再导出：

```python
con.execute("INSTALL spatial; LOAD spatial;")  # 已加载，重复执行无害
bbox = con.execute("""
    SELECT station_id
    FROM station_information
    WHERE ST_X(geometry) BETWEEN -0.12 AND -0.07
      AND ST_Y(geometry) BETWEEN 51.50 AND 51.54
""").df()
print(bbox)
```

## 21.5 场景一：有桩共享单车的供需分析

### 21.5.1 供需失衡指标

有桩系统最直接的分析是哪里的桩位与车辆错配。用 `station_information.capacity` 当分母，可以构造三个指标：

| 指标 | 公式 | 业务含义 | 阈值建议 |
| --- | --- | --- | --- |
| 车辆占比 `fill_ratio` | `num_bikes_available / capacity` | 站点有多满 | 大于 0.8 视为满桩 |
| 空桩占比 `dock_ratio` | `num_docks_available / capacity` | 有多少空位可还 | 小于 0.15 视为无桩可还 |
| 失衡度 `imbalance` | `fill_ratio - 0.5` | 正值为车多桩少，负值为车少桩多 | 绝对值大于 0.3 需要调度 |

在 DuckDB 里一条 SQL 完成：

```python
sql = """
SELECT
    i.station_id,
    i.name,
    i.capacity,
    s.num_bikes_available,
    s.num_docks_available,
    ROUND(s.num_bikes_available * 1.0 / NULLIF(i.capacity, 0), 3) AS fill_ratio,
    ROUND(s.num_docks_available * 1.0 / NULLIF(i.capacity, 0), 3) AS dock_ratio,
    ROUND(s.num_bikes_available * 1.0 / NULLIF(i.capacity, 0) - 0.5, 3) AS imbalance
FROM station_information AS i
JOIN station_status AS s USING (station_id)
ORDER BY ABS(imbalance) DESC
"""
balance = con.execute(sql).df()
print(balance)
```

`NULLIF(i.capacity, 0)` 不可省：`capacity` 可能缺失或为 0，直接除会产生 `inf` / `NaN`，而 DuckDB 对浮点除零返回 `inf` 而非报错，这种 `inf` 会一路污染下游的排序与绘图。

再按运营状态过滤，只保留真正可用的站点：

```python
usable = con.execute("""
    SELECT station_id
    FROM station_status
    WHERE is_installed = 1 AND is_renting = 1 AND is_returning = 1
""").df()
print(len(usable), "个站点可借可还")
```

### 21.5.2 站点覆盖与盲区

判断某片区有没有车可借，本质是点对覆盖问题。最简做法是把站点缓冲成服务区再与人口/建筑面做叠加，但要注意：**先投影再缓冲**。

```python
import geopandas as gpd

service = stations_m.copy()
service["geometry"] = service.geometry.buffer(300)          # 300 米服务半径

# 与普查小区叠加：每个小区命中几个站点
districts = gpd.read_file("data/districts.gpkg").to_crs(stations_m.crs)
hit = gpd.sjoin(districts, service[["station_id", "geometry"]],
                how="left", predicate="intersects")
coverage = (hit.groupby(hit.index)
               .agg(n_stations=("station_id", "count"))
               .reindex(districts.index, fill_value=0))
print(coverage["n_stations"].describe())
```

盲区即 `n_stations == 0` 的小区。若要更严谨，应把距离站点 300 米替换为沿街道到站点 300 米，那属于第 23 章的网络距离，而不是直线缓冲。

### 21.5.3 接入街道网络

共享出行的分析几乎都要落到沿路网的距离上。标准做法是把站点当作新的一层节点，用 `bridge_nodes` 以 KNN 方式连到街道节点，得到带 `is_nearby` 边的异构图：

```python
import city2graph as c2g

# street_nodes / street_edges: 已投影的街道图（见第 10 章）
nodes_dict = {
    "station": stations_m.set_index("station_id"),
    "street": street_nodes.set_index("node_id"),
}

_, bridge_edges = c2g.bridge_nodes(
    nodes_dict=nodes_dict,
    proximity_method="knn",
    source_node_types=["station"],
    target_node_types=["street"],
    k=1,                      # 每站连最近的一个街道节点
)
print(list(bridge_edges.keys()))
# [("station", "is_nearby", "street")]
```

`bridge_nodes` 的返回值是 `(nodes_dict, edges_dict)`：第一个元素是原样返回的节点字典，第二个是新增的边字典，键为 `(源类型, "is_nearby", 目标类型)` 三元组。它生成的是有向边，方向从 source 层指向 target 层；如果你需要双向可走，可以把边表用 `symmetrize_edges` 处理一次（见第 25 章），或在建 NetworkX 图时用 `directed=False` 合并。

拼装成完整图后即可做网络分析：

```python
edges_dict = {
    ("street", "connects_to", "street"): street_edges,
    **bridge_edges,
}
G = c2g.gdf_to_nx(nodes=nodes_dict, edges=edges_dict, directed=False)
print(G.number_of_nodes(), G.number_of_edges())
```

> 注意：`bridge_nodes` 的 KNN 建立在坐标上，因此街道节点与站点必须在同一投影 CRS，且距离单位一致。混用经纬度会得到毫无意义的最近邻。

## 21.6 场景二：无桩车辆与车型结构

### 21.6.1 free_bike_status 的读法

无桩数据没有站点概念，每一行就是一辆车。第一步永远是剔除不可租的车：

```python
available = bikes[(bikes["is_reserved"] == 0) & (bikes["is_disabled"] == 0)].copy()
print(f"可用 {len(available)} / 总 {len(bikes)}")
```

两个布尔字段的语义容易搞混：

| 字段 | 为 1 的含义 | 是否可租 |
| --- | --- | --- |
| `is_reserved` | 已被用户预约、正在被骑走或锁定 | 否 |
| `is_disabled` | 车辆故障，运营方标记为不可用 | 否 |

### 21.6.2 空间聚集：找车堆与无车区

无桩运营的核心矛盾是车辆淤积与调度。可以用等距网格加计数得到一张粗粒度密度图：

```python
import numpy as np

xmin, ymin, xmax, ymax = available.total_bounds
step = 500  # 500 米网格
gx = np.arange(xmin, xmax + step, step)
gy = np.arange(ymin, ymax + step, step)

cell_x = np.digitize(available.geometry.x, gx) - 1
cell_y = np.digitize(available.geometry.y, gy) - 1
available["cell"] = [f"{i}_{j}" for i, j in zip(cell_x, cell_y)]
density = available.groupby("cell").size().sort_values(ascending=False)
print(density.head(10))
```

要落到区域层面，把车辆点与行政区面做空间连接更实用：

```python
joined = gpd.sjoin(available, districts[["district_id", "geometry"]],
                   how="left", predicate="within")
per_km2 = (joined.groupby("district_id").size()
                 / (districts.set_index("district_id").geometry.area / 1e6))
print(per_km2.sort_values(ascending=False).head())
```

### 21.6.3 车型结构：电动化比例

`vehicle_types` 是字典表，`free_bike_status.vehicle_type_id` 是外键。两者在 DuckDB 里 `LEFT JOIN` 即可：

```python
mix = con.execute("""
    SELECT t.form_factor, t.propulsion_type, COUNT(*) AS n
    FROM free_bike_status AS f
    LEFT JOIN vehicle_types AS t USING (vehicle_type_id)
    GROUP BY 1, 2
    ORDER BY n DESC
""").df()
print(mix)
mix["share"] = mix["n"] / mix["n"].sum()
```

对无桩车队，`propulsion_type = electric_assist` 的比例直接决定充电调度压力；`max_range_meters` 可以进一步估计低电量车辆的分布，但 GBFS 本身不暴露当前电量，只有车型的额定续航。

## 21.7 与其他图结合

### 21.7.1 与 GTFS 组成多模式图

共享单车最常见的分析语境是最后一公里：地铁站到目的地。把 GBFS 站点作为独立节点层、与公交站点层用距离连接，就得到三层异构图：

```python
bus_nodes, bus_edges = c2g.travel_summary_graph(gtfs_con, directed=False)

nodes_dict = {
    "station": stations_m.set_index("station_id"),
    "bus_stop": bus_nodes.to_crs(stations_m.crs).set_index("stop_id"),
}
edges_dict = {("bus_stop", "rides_to", "bus_stop"): bus_edges.to_crs(stations_m.crs)}

_, transfer = c2g.bridge_nodes(
    nodes_dict=nodes_dict,
    proximity_method="fixed_radius",
    source_node_types=["station"],
    target_node_types=["bus_stop"],
    radius=150,               # 站点 150 米内的公交站视为可换乘
)
edges_dict.update(transfer)
G = c2g.gdf_to_nx(nodes_dict, edges_dict, directed=False)
```

这一步的语义是换乘概率代理：真实换乘取决于步行路径、过街设施与时间，`radius` 只是可解释的简化。写报告时应说明半径与依据。

### 21.7.2 用 network_costs 计算站点可达性

有了街道图，就能算从任意点到最近的可借站点要走多远。`network_costs` 接收起点、终点与图，返回带 `origin`、`destination`、`cost` 三列的 DataFrame：

```python
costs = c2g.network_costs(
    home_points,                     # GeoDataFrame，点，与街道同 CRS
    stations_m,                      # 站点
    street_edges,                    # 边 GeoDataFrame
    weight="length",                 # 用几何长度当成本；也可用 travel_time_sec
    k=3,                             # 每个起点保留最近 3 个站
    threshold=1200,                  # 1200 米内才算可达
    connect_to="node",
    include_connection_distance=True,
)
print(costs.head())
```

| 参数 | 本例取值 | 作用 |
| --- | --- | --- |
| `weight` | `"length"` | 成本单位；省略时默认用平面几何长度 |
| `k` | `3` | 每个起点最多保留 3 个终点，按成本升序、并列时按输入顺序 |
| `threshold` | `1200` | 成本上界（含），超过即不返回 |
| `connect_to` | `"node"` | 端点吸附到最近节点；`"edge"` 则投影到线段上并按比例计费 |
| `include_connection_distance` | `True` | 追加 `connection_distance` 列，量化吸附带来的最后一米误差 |

`connection_distance` 常被忽略却很重要：起点若离路网 400 米，网络成本只算了上路之后的部分。把它并入总成本（例如按步行速度折算成秒）才符合直觉。

### 21.7.3 导出为图神经网络的节点特征

站点表本身就是一张漂亮的节点特征表：`capacity`、`fill_ratio`、`imbalance`、`num_bikes_available`，加上到最近地铁站的距离、300 米内 POI 数，可以直接作为异构图里 `station` 层的节点特征。流程是：

1. 用 `bridge_nodes` 建好多层图；
2. 把特征并入节点 GeoDataFrame 的列（列顺序即 PyG 的通道顺序）；
3. 用 `c2g.gdf_to_pyg(...)` 转成 `HeteroData`（详见[第07章 PyTorchGeometric转换与异构图](https://znlgis.github.io/gis/tutorial/city2graph/第07章-PyTorchGeometric转换与异构图/)）。

注意 GBFS 的字段是瞬时值，直接喂给 GNN 会引入抓取时刻偏差。稳妥做法是多期快照取均值或分位数，或按 `last_reported` 加权。

### 21.7.4 与等时圈结合

把站点当作中心点，`create_isochrone` 可以直接给出从该站出发 5/10/15 分钟能覆盖的范围：

```python
iso = c2g.create_isochrone(
    edges=street_edges,
    center_point=stations_m.loc[stations_m["station_id"] == "S001"].geometry.iloc[0],
    threshold=[300, 600, 900],     # 秒；要求 street_edges 上有时间类权重
    edge_attr="travel_time_sec",
    method="concave_hull_alpha",
    hull_ratio=0.1,
)
print(iso["threshold"])
print((iso.geometry.area / 1e6).round(3))
```

多站点时把 `center_point` 传成列表，可达性会在所有中心之间取并集（详见[第24章 等时圈与可达性分析](https://znlgis.github.io/gis/tutorial/city2graph/第24章-等时圈与可达性分析/)）。

## 21.8 时序快照与多期对比

### 21.8.1 为什么要自己造时间序列

GBFS 只描述"此刻"，但几乎所有的调度决策都依赖"过去几小时发生了什么"。要把快照变成时序，只有一条路：**按固定周期抓取并留档**。抓取本身不属于 City2Graph 的职责，但留档的目录结构会直接决定后续能否用 `load_gbfs` 顺利读入。

推荐两种归档布局，各有取舍：

| 布局 | 目录结构 | 优点 | 缺点 |
| --- | --- | --- | --- |
| 按时次分目录 | `gbfs/2026-03-01T08/`、`gbfs/2026-03-01T09/` | `load_gbfs` 一次读一期，语义干净 | 一期一个连接，需要自己在外部拼表 |
| 文件名带时次 | `gbfs/station_status_20260301T08.json` | 单次加载即可看到全部期次 | 表名带时间戳，表会爆炸；且表名合法性风险高 |

第一种更稳。原因在 21.3.3 已经说过：`load_gbfs` 用 `CREATE OR REPLACE` 覆盖同名表，而 `rglob` 是递归的。同一目录树里出现同名文件，只有最后遍历到的那个能存活。

### 21.8.2 把多期结果拼成一张长表

每期加载后立刻转成 `DataFrame`，补一个时次列，再用 `pandas.concat` 纵向拼接：

```python
from pathlib import Path

import pandas as pd

import city2graph as c2g

snapshots = sorted(Path("data/gbfs_history").glob("2026-*"))
frames = []
for snap in snapshots:
    with c2g.load_gbfs(snap) as con:
        df = con.execute("SELECT * FROM station_status").df()
    df["snapshot"] = snap.name          # 例：2026-03-01T08
    frames.append(df)

history = pd.concat(frames, ignore_index=True)
print(history.shape, history["snapshot"].nunique())
```

得到长表后，"某站一天内的车辆数曲线"就只是一次 `groupby`：

```python
curve = (history[history["station_id"] == "S001"]
         .set_index("snapshot")["num_bikes_available"]
         .sort_index())
print(curve)
```

### 21.8.3 常见时序指标

把长表按站点聚合，可以得到几个直接可用的调度指标：

| 指标 | 定义 | 用途 |
| --- | --- | --- |
| 空站率 | `num_bikes_available == 0` 的时次占比 | 判断借车失败风险 |
| 满桩率 | `num_docks_available == 0` 的时次占比 | 判断还车失败风险 |
| 日内波动 | 各时次车辆数的标准差 / 均值 | 判断是否需要人工调度 |
| 均值回归速度 | 相邻时次差值的绝对值均值 | 判断系统的自平衡能力 |

```python
stats = history.groupby("station_id").agg(
    空站率=("num_bikes_available", lambda s: (s == 0).mean()),
    满桩率=("num_docks_available", lambda s: (s == 0).mean()),
    日均车数=("num_bikes_available", "mean"),
    波动=("num_bikes_available", lambda s: s.std() / max(s.mean(), 1e-9)),
).round(3)
print(stats.sort_values("空站率", ascending=False).head(10))
```

`lambda` 里对均值做 `max(..., 1e-9)` 是防御性写法：若某站在所有时次都是 0 辆，`mean()` 为 0，直接相除会得到 `inf` 或 `NaN`，后续排序会把这类站排到异常位置。

### 21.8.4 时段对比：早高峰与晚高峰

如果时次命名里带小时，可以切出早晚高峰再对比：

```python
hour = history["snapshot"].str[-2:].astype(int)
history["period"] = pd.cut(hour, bins=[-1, 6, 9, 16, 19, 23],
                           labels=["夜间", "早高峰", "日间", "晚高峰", "夜间2"])
pivot = (history.pivot_table(index="station_id", columns="period",
                            values="num_bikes_available", aggfunc="mean")
                .round(2))
print(pivot.head())
```

早晚高峰的差值本身就是一张"潮汐地图"：住宅区早高峰车少、晚高峰车多，办公区相反。把差值填回站点几何，就是一张可以直接给调度团队看的图：

```python
pivot["潮汐差"] = (pivot["晚高峰"] - pivot["早高峰"]).round(2)
tidal = stations.set_index("station_id").join(pivot["潮汐差"])
print(tidal.sort_values("潮汐差").head())   # 最负：早上被骑空
```

### 21.8.5 落盘为 Parquet 以便复用

GBFS 的 JSON 解析成本不高，但反复解析几十期仍然浪费。把标准化后的长表落成 Parquet，后续用 DuckDB 直接读：

```python
history.to_parquet("data/gbfs_history.parquet", index=False)

import duckdb

con2 = duckdb.connect(":memory:")
con2.execute("INSTALL spatial; LOAD spatial;")
print(con2.execute("""
    SELECT snapshot, COUNT(*) AS n, SUM(num_bikes_available) AS bikes
    FROM read_parquet('data/gbfs_history.parquet')
    GROUP BY snapshot ORDER BY snapshot
""").df())
```

Parquet 路径里的单引号在 SQL 字符串中必须转义或改用双引号包裹的标识符；在 Python 里最省事的写法是把路径当参数传入：

```python
sql = "SELECT * FROM read_parquet(?) LIMIT 5"
print(con2.execute(sql, ["data/gbfs_history.parquet"]).df())
```

### 21.8.6 时序分析的三个陷阱

1. **`last_reported` 不等于抓取时刻**。运营方的上报可能延迟数分钟到数十分钟，直接用它当时间轴会得到锯齿状的伪波动。要么用文件名里的抓取时次，要么接受延迟并在报告中说明。
2. **站点集合会变**。新站上线、老站拆除都会让 `station_id` 集合变化。拼接多期后应检查每个时次的站点数，异常跳变往往说明数据源变了，而不是真实的运营变化。
3. **`ttl` 是过期时间，不是采样间隔**。GBFS 的 `ttl` 告诉消费者"多久之内这份数据还算新"，运营方常在 `ttl` 内不更新内容。按 `ttl` 的一半或更短去抓，才可能抓到真实变化。

```python
counts = history.groupby("snapshot")["station_id"].nunique()
print(counts.describe())
# 若 max/min 差距很大，先排查站点集合变化再谈趋势
```

## 21.9 注意事项与常见错误

| 现象 | 根因 | 处理方式 |
| --- | --- | --- |
| 抛 `IOException` 提到 spatial 扩展 | 首次 `INSTALL spatial` 需要联网或本地扩展缓存 | 在有网环境预装扩展，或改用 21.4.4 的直接读 `lat`/`lon` 路径，完全不依赖 spatial |
| 表不存在，但文件明明在 | 文件名不是标准名，或 JSON 无 `data`，或建表失败被静默跳过 | 打开 `logging` 看 `GBFS loaded:` 与 exception 记录 |
| 只有一张表 | 目录里只有一个 JSON，或同名文件互相覆盖 | `SHOW TABLES` 自查；多期快照分目录、分次加载 |
| 数值列变成字符串 | 混合类型（有的站有该字段、有的没有，或类型不一致） | SQL 里显式 `CAST(col AS DOUBLE)`，或加载前统一清洗 |
| 出现 `inf` | `capacity` 为 0 时做除法 | 用 `NULLIF(capacity, 0)` |
| 缓冲半径离谱 | 数据是 `EPSG:4326`（度）却按米缓冲 | 先 `to_crs` 到米制投影 |
| 站点连到了错误的街道节点 | KNN 在不同 CRS 间计算 | 统一投影后再 `bridge_nodes` |
| `bridge_nodes` 报缺少列 | 节点 GeoDataFrame 未设索引，或层名与 `source_node_types` 不一致 | 用 `set_index("station_id")`，层名与字典键保持一致 |
| 多期快照被合并成一张表 | `rglob` 递归加 `CREATE OR REPLACE` | 每期一个目录、分别加载；表名必须合法 |
| `gbfs.json` 生成的表只有一列 `en` | v2 的语言嵌套结构 | 正常现象；自动发现只在联网抓取时有用 |

性能上的几条经验：

- `load_gbfs` 是逐文件建表，城市级 feed（几万个车辆点）通常在秒级完成；瓶颈一般在后续的空间连接与最短路，而不是加载。
- 需要多期快照对比时，不要在一个连接里覆盖同名表；把每期读成 `DataFrame`，加一列 `snapshot_time` 后 `pd.concat`。
- 车辆点做空间连接前先按属性过滤（`is_reserved == 0`），能显著减少参与空间索引的要素数。
- 若同一分析要反复用同一份 GBFS，建议加载一次后写 Parquet 落盘，再用 DuckDB 直接查 Parquet，避免每次重解析 JSON。

## 21.10 小结

本章从规范到代码走完了 GBFS 的完整链路。核心结论可以压缩成五条：

1. **GBFS 是快照，不是行程**。它回答此刻供给如何分布，不回答人怎么移动。
2. **`load_gbfs(path)` 只做一件事：把目录里的 JSON 按文件名摊平成 DuckDB 表**，并在 `lat`/`lon` 同时存在时补一个 `geometry` 列。
3. **落表由六个规则决定**：行来自 `data` 下五个白名单键（否则整份 `data` 一行）、表名来自文件名、类型由 pandas 推断、几何仅看 `lat`/`lon`、同名表后写覆盖、单文件失败静默跳过。掌握这六条，任何真实 feed 的加载结果都能预判。
4. **有桩看两张表、无桩看一张表**：`station_information` 加 `station_status` 支撑供需与覆盖分析，`free_bike_status` / `vehicle_status` 支撑车辆分布与车型结构分析。
5. **接入网络才是分析的开始**：`bridge_nodes` 把站点挂到街道/公交层，`network_costs` 与 `create_isochrone` 把点变成可达范围，`gdf_to_pyg` 把点变成特征。

下一章讨论元路径（metapath）：当图里存在多种节点与多类边时，如何把 `amenity → segment → segment → amenity` 这种多跳语义压成一条可直接学习的边。

---

<div class="chapter-nav">
  <a href="https://znlgis.github.io/gis/tutorial/city2graph/第20章-合成GTFS与OSM公交/" class="chapter-nav__prev">← 上一章</a>
  <a href="https://znlgis.github.io/gis/tutorial/city2graph/" class="chapter-nav__dir">目录</a>
  <a href="https://znlgis.github.io/gis/tutorial/city2graph/第22章-元路径建图/" class="chapter-nav__next">下一章 →</a>
</div>

