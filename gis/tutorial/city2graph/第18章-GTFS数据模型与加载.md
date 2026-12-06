---
layout: default
title: 第18章 GTFS数据模型与加载
---

# 第18章 GTFS数据模型与加载

公共交通分析绕不开 GTFS。这个由 Google 与波特兰 TriMet 在 2005 年发起的格式，如今是全世界公交时刻表的通用语言：伦敦交通局、东京地铁、北京公交、纽约 MTA 的数据都以它发布。GTFS 的本体极其朴素——**一个 zip 包里装着一堆 CSV 文本文件**——但正是这种朴素让它能被任何语言、任何工具读取，也让它成为交通网络分析的事实标准。

City2Graph 对 GTFS 的处理有一个明确取舍：**不做对象模型映射，直接把表读进 DuckDB**。好处是可以直接用 SQL 查询千万行级别的 `stop_times`，坏处是你必须先理解 GTFS 的表间关系才能正确使用它。本章先把 GTFS 的数据模型讲清楚，再拆开 `load_gtfs` 的实现细节、元数据（metadata）机制与 `get_gtfs_summary` 的报告结构，最后给出完整的加载与检视流程。

---

## 18.1 本章导读

### 18.1.1 学习目标

| 能力 | 说明 |
|------|------|
| 理解 GTFS 表结构 | 知道 `agency`/`routes`/`trips`/`stop_times`/`calendar` 之间怎么连接 |
| 正确加载 feed | 用 `load_gtfs` 把 zip 读进 DuckDB，理解返回对象是什么 |
| 直接查数据 | 会用 SQL 从连接里取表、算统计、看样本 |
| 读懂元数据 | 理解 `include_metadata` 的作用与 `city2graph_metadata.json` 的意义 |
| 解读摘要报告 | 用 `get_gtfs_summary` 检查 feed 规模、服务日、假设与警告 |
| 排查加载问题 | 认出"表缺失""坐标系""日期格式""时钟格式"等常见坑 |

### 18.1.2 为什么用 DuckDB

在 City2Graph 之前，多数 Python 交通分析库用 pandas 加载 GTFS。pandas 能用，但有几个硬伤：

| 问题 | pandas | DuckDB |
|------|--------|--------|
| 大表内存 | 全量进内存 | 列式存储，可流式处理 |
| `stop_times` 千万行 | 几 GB 内存 | 数百 MB 量级 |
| 聚合查询 | 手写 groupby | SQL，优化器自动并行 |
| 跨表 join | merge 链 | SQL join，谓词下推 |
| 空间运算 | 需 GeoPandas | 内置 spatial 扩展 |

伦敦 TfL 的 feed 有 1780 万行 `stop_times`。用 pandas 读进来是灾难，用 DuckDB 只是一次 `read_csv` 加一次 `CREATE TABLE`。所以 City2Graph 选择 DuckDB 作为 GTFS 的运行时容器——这不是为了炫技，是被数据规模逼出来的。

### 18.1.3 本章在全书中的位置

第 17 章讲 OD 数据，第 18–20 章讲 GTFS，构成"交通数据"这个小单元：

| 章节 | 输入 | 核心函数 | 输出 |
|------|------|----------|------|
| 第 18 章 | GTFS zip | `load_gtfs`、`get_gtfs_summary` | DuckDB 连接 |
| 第 19 章 | DuckDB 连接 | `get_od_pairs`、`travel_summary_graph` | OD 表、站间图 |
| 第 20 章 | OSM / 自建表 | `load_osm_transport`、`create_gtfs` | 合成的 DuckDB 连接 |

读第 18 章时可以先不关心"怎么建图"，只需建立对 GTFS 数据模型的直觉。第 19 章的所有函数都以本章的 DuckDB 连接为输入。

---

## 18.2 概念原理：GTFS 规范的核心表

### 18.2.1 一个真实的 feed 长什么样

把 `itm_london_gtfs.zip` 解开，看到的是这样的文件列表：

```text
agency.txt
calendar.txt
calendar_dates.txt
feed_info.txt
frequencies.txt
routes.txt
shapes.txt
stop_times.txt
stops.txt
trips.txt
```

每个 `.txt` 其实是一个逗号分隔的 CSV（UTF-8 编码，首行是列名）。规范里定义了十几个可选文件，但实际 feed 通常只包含其中一部分。City2Graph 的 `_REQUIRED` 常量列出了它认识的全部表：

```python
_REQUIRED = {
    "agency": ["agency_name", "agency_url", "agency_timezone"],
    "stops": ["stop_id"],
    "routes": ["route_id", "route_type"],
    "trips": ["route_id", "service_id", "trip_id"],
    "stop_times": ["trip_id", "arrival_time", "departure_time", "stop_id", "stop_sequence"],
    "calendar": ["service_id", "monday", "tuesday", "wednesday", "thursday",
                 "friday", "saturday", "sunday", "start_date", "end_date"],
    "calendar_dates": ["service_id", "date", "exception_type"],
    "shapes": ["shape_id", "shape_pt_lat", "shape_pt_lon", "shape_pt_sequence"],
    "frequencies": ["trip_id", "start_time", "end_time", "headway_secs"],
    "transfers": ["transfer_type"],
    "pathways": ["pathway_id", "from_stop_id", "to_stop_id", "pathway_mode", "is_bidirectional"],
    "levels": ["level_id", "level_index"],
    "feed_info": ["feed_publisher_name", "feed_publisher_url", "feed_lang"],
    "attributions": ["organization_name"],
}
```

这张表值得反复回看——它既是 City2Graph 认识的表清单，也是"最小必需列"的定义。

### 18.2.2 表间关系图

GTFS 的表不是孤立的，靠一串 ID 连接：

```text
agency ──agency_id──> routes ──route_id──> trips ──trip_id──> stop_times
                                              │                    │
                                     service_id                   stop_id
                                              │                    │
                                              v                    v
                              calendar / calendar_dates          stops
                                              │
                                              └───── shape_id ──> shapes

                                 trips ──trip_id──> frequencies
```

用文字描述这条链：

1. `agency` 定义运营方（公司、机构），一个 feed 可以有多个。
2. `routes` 定义线路（"25 路""山手线"），每条线属于一个 agency。
3. `trips` 定义**一趟具体的车**（8:05 从起点发出那班），每趟车属于一条 route，并绑定一个 `service_id`（服务模式）。
4. `calendar` / `calendar_dates` 定义 `service_id` 在哪些日期有效（工作日？周末？特定节日？）。
5. `stop_times` 定义每趟车**依次停靠哪些站、几点到、几点走**。
6. `stops` 定义站点位置（经纬度）与层级关系（站台、车站、出入口）。
7. `shapes` 定义车辆的行驶轨迹（可选，用于画线）。
8. `frequencies` 定义"这趟车每 N 分钟发一班"（可选，用于高频线路，避免写几百趟车）。

### 18.2.3 站点层级（location_type）

`stops` 表不只有"站台"，还有"车站""出入口""节点"：

| `location_type` | 含义 | 是否有坐标 | 是否需要 `parent_station` |
|----------------|------|-----------|------------------------|
| `0`（默认） | 站台 / 停靠点 | 是 | 可无 |
| `1` | 车站 | 是 | 无 |
| `2` | 出入口 | 是 | **必须有** |
| `3` | 通用节点 | 可无 | **必须有** |
| `4` | 登车区域 | 是 | **必须有** |

City2Graph 的 `_validate_stops` 强制这套规则：

```python
location = row.get("location_type") if _present(row.get("location_type")) else "0"
if location not in {"0", "1", "2", "3", "4"}:
    issues.append(f"stops {row['stop_id']}: invalid location_type")
if location in {"0", "1", "2"}:
    if not _present(row.get("stop_name")):
        issues.append(f"stops {row['stop_id']}: missing stop_name")
    for field, limit in (("stop_lat", 90), ("stop_lon", 180)):
        value = pd.to_numeric(str(row.get(field)), errors="coerce")
        if pd.isna(value) or not -limit <= value <= limit:
            issues.append(f"stops {row['stop_id']}: invalid {field}")
if location in {"2", "3", "4"} and not _present(row.get("parent_station")):
    issues.append(f"stops {row['stop_id']}: missing parent_station")
```

为什么这很重要？因为**建图时只应该用 `location_type=0` 的站台**。如果误把 `location_type=1` 的车站当停靠点，会出现"同一物理站点被算两次"的问题。第 20 章的 `stop_level` 参数（`station` / `platform`）就是在处理这件事。

### 18.2.4 日期与时间：两个不同的坐标系

GTFS 有两套时间表示，混淆它们是新手最常犯的错误：

**日期**：`YYYYMMDD` 字符串，如 `20250601`。出现在 `calendar.start_date`、`calendar.end_date`、`calendar_dates.date`。

**时刻**：`HH:MM:SS` 字符串，如 `08:05:00`。出现在 `stop_times.arrival_time` / `departure_time`、`frequencies.start_time` / `end_time`。

时刻有一个反直觉的设定：**小时数可以超过 23**。地铁末班车凌晨 1 点发车，在 feed 里写成 `25:30:00`（表示服务日次日 1:30）。这个设计是为了让"同一个服务日的所有时刻"保持单调递增，方便做时刻表运算。

处理超过 24 点的小时数时，不能直接用 `datetime.strptime`——它会报错。City2Graph 有一个专门的解析函数 `_time_to_seconds`，把 `HH:MM:SS` 转成"从服务日零点起的秒数"：

```python
from city2graph.gtfs.schema import _time_to_seconds

print(_time_to_seconds("08:05:00"))    # 29100.0
print(_time_to_seconds("25:30:00"))    # 91800.0
print(_time_to_seconds("00:00:00"))    # 0.0
```

这个"秒数"表示贯穿全书的所有交通分析函数。`get_od_pairs` 输出的 `travel_time_sec`、`travel_summary_graph` 输出的 `travel_time_sec`，都是这个量纲。

### 18.2.5 服务模式：calendar 与 calendar_dates 的配合

`service_id` 是"服务模式"的标识，它的有效性由两张表共同决定：

**`calendar`**：周期性规则。每周七天各一个 0/1 标志，加起止日期。

| service_id | mon | tue | wed | thu | fri | sat | sun | start_date | end_date |
|-----------|-----|-----|-----|-----|-----|-----|-----|-----------|----------|
| 1 | 1 | 1 | 1 | 1 | 1 | 0 | 0 | 20250530 | 20260228 |
| 3 | 0 | 0 | 0 | 0 | 0 | 1 | 0 | 20250530 | 20260228 |
| 19 | 0 | 0 | 0 | 0 | 0 | 0 | 1 | 20250530 | 20260228 |

**`calendar_dates`**：日期级例外。`exception_type=1` 表示"这天加开"，`2` 表示"这天停运"。

| service_id | date | exception_type |
|-----------|------|----------------|
| 20458 | 20250903 | 1 |
| 31969 | 20251001 | 2 |

合成逻辑（`_build_active_dates` 的实现顺序）：

1. 对 `calendar` 的每一行，枚举 `[start_date, end_date]` 内的每一天，检查该天的星期几标志是否为 1。命中的 `(service_id, date)` 写入 `_active_dates` 临时表。
2. 对 `calendar_dates` 中 `exception_type=1` 的行，把 `(service_id, date)` 插入 `_active_dates`（去重由后续 `DISTINCT` 保证）。
3. 对 `exception_type=2` 的行，从 `_active_dates` 中删除对应记录。

```python
con.execute("""
    DELETE FROM _active_dates
    WHERE (service_id, active_date) IN (
        SELECT service_id, parsed_date
        FROM _cal_dates_parsed
        WHERE try_cast(exception_type as integer) = 2
    )
""")
```

这个顺序不能颠倒：必须"先加后删"，否则停运日可能被后续的加开记录覆盖。

### 18.2.6 频率模型：frequencies 表

高频线路（如北京地铁 2 号线早高峰 2 分钟一班）如果为每一班都写一条 `trips` 记录，feed 会膨胀到不可维护。GTFS 的解决方式是 `frequencies` 表：

| trip_id | start_time | end_time | headway_secs | exact_times |
|---------|-----------|----------|--------------|-------------|
| T1 | 07:00:00 | 09:00:00 | 600 | 0 |

含义：`T1` 这个"模板车"在 07:00–09:00 之间每 600 秒发一班，共 12 班。

`exact_times` 是个关键字段：

| 值 | 含义 | 班次计算 |
|----|------|----------|
| `0`（默认） | 频率式服务，不保证精确时刻 | "期望班次"，可能是小数 |
| `1` | 精确时刻表，班次严格按 `headway` 排 | 可精确计数 |

City2Graph 在计算 `frequency` 属性时对这两种情况区别处理（详见第 19 章）。校验函数 `_validate_frequencies` 会检查：

- `start_time < end_time`
- `headway_secs` 是正整数
- 同一 `trip_id` 的多个时段不重叠
- 同一 `trip_id` 不能混用 `exact_times=0` 与 `1`

```python
periods.sort()
if any(left[1] > right[0] for left, right in pairwise(periods)):
    issues.append(f"frequencies {trip_id}: overlapping periods")
if len(exact_values) > 1:
    issues.append(f"frequencies {trip_id}: inconsistent exact_times")
```

---

## 18.3 API 详解：`load_gtfs`

### 18.3.1 函数签名

```python
city2graph.transportation.load_gtfs(
    path: str | pathlib.Path,
    *,
    include_metadata: bool = True,
) -> duckdb.DuckDBPyConnection
```

只有两个参数，非常克制。返回的是 **DuckDB 连接对象**，不是一个自定义的 feed 类——这是理解 City2Graph 交通模块的关键：它不封装数据，只提供一个查询入口。

### 18.3.2 参数说明

| 参数 | 类型 | 默认值 | 含义 |
|------|------|--------|------|
| `path` | str / Path | 必填 | GTFS zip 文件路径 |
| `include_metadata` | bool | `True` | 是否恢复内嵌的 `city2graph_metadata.json` |

`include_metadata` 的默认值来自生成配置的注册表：

```python
_INCLUDE_METADATA = bool(_default("include_metadata"))   # defaults.json 里是 true
```

也就是说默认行为是"如果 zip 里有 City2Graph 元数据，就恢复它；没有就正常加载"。设为 `False` 时只读 GTFS 表，忽略元数据——这在你想"干净地"分析一个 feed、不受生成假设影响时有用。

### 18.3.3 加载过程逐行拆解

`load_gtfs` 的实现只有四十来行，但每一步都有用意：

```python
con = duckdb.connect(":memory:")
try:
    _ensure_graph_sql_support(con)

    has_files = False
    embedded_metadata = None

    try:
        with tempfile.TemporaryDirectory() as tmp_dir, zipfile.ZipFile(path) as zf:
            if include_metadata and _METADATA_FILENAME in zf.namelist():
                embedded_metadata = zf.read(_METADATA_FILENAME)
            for name in zf.namelist():
                if name.endswith(".txt") and not name.endswith("/"):
                    has_files = True
                    table_name = name.rsplit("/", 1)[-1].replace(".txt", "")
                    file_path = str(Path(tmp_dir) / "table.csv")
                    with zf.open(name) as source, Path(file_path).open("wb") as target:
                        shutil.copyfileobj(source, target)
                    con.read_csv(file_path, all_varchar=True, auto_detect=True).create(table_name)
    except (OSError, zipfile.BadZipFile, duckdb.Error):
        logger.exception("Failed to read GTFS archive at %s", path)
        return con

    if not has_files:
        logger.warning("No GTFS files found in %s", path)
        return con

    tables = sorted(_list_tables(con))

    if "stops" in tables:
        _materialize_loaded_stop_geometry(con)

    if embedded_metadata is not None:
        _restore_metadata(con, embedded_metadata)

    logger.info("GTFS loaded: %s", ", ".join(tables))
    return con
except Exception:
    con.close()
    raise
```

逐步说明：

#### §1 内存数据库

`duckdb.connect(":memory:")` 建一个进程内数据库。没有任何文件落盘，进程结束即消失。对分析场景这是最优选择：读写快，无需清理，不会污染工作目录。

#### §2 加载 spatial 扩展

`_ensure_graph_sql_support(con)` 做两件事：

```python
try:
    con.execute("LOAD spatial;")
except duckdb.Error:
    try:
        con.execute("INSTALL spatial; LOAD spatial;")
    except duckdb.Error as error:
        msg = "DuckDB spatial extension is required to build transport graph geometries."
        raise RuntimeError(msg) from error

_ensure_time_sql_support(con)
```

先试 `LOAD`（已安装的情况），失败则 `INSTALL + LOAD`（首次使用，需要联网下载扩展）。如果两者都失败，抛明确错误：`DuckDB spatial extension is required`。

这一步意味着**首次使用需要网络**（下载 spatial 扩展）。离线环境请提前 `INSTALL spatial`。

同时注册了 `time_to_seconds` 标量函数（把 `HH:MM:SS` 转秒数），供后续 SQL 使用。

#### §3 解压与建表

```python
for name in zf.namelist():
    if name.endswith(".txt") and not name.endswith("/"):
        has_files = True
        table_name = name.rsplit("/", 1)[-1].replace(".txt", "")
        file_path = str(Path(tmp_dir) / "table.csv")
        with zf.open(name) as source, Path(file_path).open("wb") as target:
            shutil.copyfileobj(source, target)
        con.read_csv(file_path, all_varchar=True, auto_detect=True).create(table_name)
```

这段代码有几个细节：

1. **只认 `.txt` 且非目录项**。GTFS 规范就是 `.txt`，所以 `.csv` 会被忽略。
2. **支持 zip 内嵌套目录**。用 `rsplit("/", 1)[-1]` 取文件名部分，所以 `feed/stops.txt` 也能读成 `stops` 表。
3. **临时文件名统一叫 `table.csv`**。因为每次循环都会覆盖，不需要为每个表单独命名。
4. **`all_varchar=True`**：所有列先读成字符串！这是关键决策。GTFS 里 `stop_lat` 可能是 `"51.5"` 也可能是 `""`，`stop_sequence` 可能是整数也可能是 `"1.0"`。统一读字符串，后续在 SQL 里 `try_cast` 到目标类型，避免 `auto_detect` 猜错类型导致的整列丢失。
5. **`auto_detect=True`**：让 DuckDB 自己判断分隔符与引号（虽然 GTFS 规范是逗号，但现实里的 feed 未必干净）。

#### §4 失败处理

```python
except (OSError, zipfile.BadZipFile, duckdb.Error):
    logger.exception("Failed to read GTFS archive at %s", path)
    return con
```

注意这里返回的是**空连接**而不是抛异常！这是个容易踩的坑：如果 zip 损坏，`load_gtfs` 不报错，你拿到一个没有任何表的连接，后续操作才会因"表不存在"而失败。

同理：

```python
if not has_files:
    logger.warning("No GTFS files found in %s", path)
    return con
```

zip 里没有 `.txt` 文件时也只警告，返回空连接。

**实践建议**：加载后立刻检查表列表，尽早发现问题：

```python
tables = {r[0] for r in con.execute("SHOW TABLES").fetchall()}
if not tables:
    raise RuntimeError("GTFS 加载失败：feed 为空或格式错误")
```

#### §5 物化站点几何

```python
if "stops" in tables:
    _materialize_loaded_stop_geometry(con)
```

这一步把 `stop_lon` / `stop_lat` 转成真正的 DuckDB `GEOMETRY` 列。核心 SQL 是 `_STOP_GEOMETRY_SQL`：

```sql
CASE
    WHEN try_cast(stop_lon AS DOUBLE) BETWEEN -180 AND 180
     AND try_cast(stop_lat AS DOUBLE) BETWEEN -90 AND 90
    THEN ST_Point(CAST(stop_lon AS DOUBLE), CAST(stop_lat AS DOUBLE))
END
```

注意 `CASE WHEN` 没有 `ELSE`——坐标非法时结果是 `NULL`。文档里写得很清楚：

```text
Stops with missing or invalid coordinate values are kept with null geometry.
```

也就是说**非法坐标的站点不会被丢弃**，只是几何为 `NULL`。这是个好设计：站点信息仍然可用于统计，只是画不出位置。第 19 章的 `travel_summary_graph` 在转成 GeoDataFrame 时保留这些站点（几何为空），转 NetworkX 时才剔除。

#### §6 恢复元数据

```python
if embedded_metadata is not None:
    _restore_metadata(con, embedded_metadata)
```

如果是 City2Graph 生成的 feed，zip 里会有 `city2graph_metadata.json`，其中记录了生成时的所有假设。恢复后会写入一张内部表 `_city2graph_metadata`，供 `get_gtfs_summary` 读取。

### 18.3.4 返回的连接有哪些表

加载完成后，`SHOW TABLES` 的结果取决于 zip 内容。以伦敦 TfL feed 为例：

| 表 | 行数 | 说明 |
|----|------|------|
| `agency` | 56 | 运营方 |
| `calendar` | 576 | 服务模式 |
| `calendar_dates` | 40264 | 日期例外 |
| `feed_info` | 1 | feed 元信息 |
| `frequencies` | 61 | 频率模板 |
| `routes` | 1087 | 线路 |
| `shapes` | 147172 | 轨迹点 |
| `stop_times` | 17807603 | **停站时刻（最大表）** |
| `stops` | 24745 | 站点 |
| `trips` | 488935 | 车次 |

另外还有几张临时表会在分析过程中被创建（`_active_dates`、`_stop_time_legs` 等），它们的存在周期只到查询结束。

---

## 18.4 直接查询：把连接当数据库用

### 18.4.1 基本查询

`load_gtfs` 返回的是标准 DuckDB 连接，所以可以直接用它的 API：

```python
import city2graph as c2g

con = c2g.load_gtfs("data/london_gtfs.zip")

    # 方式一：fetchall
n_trips = con.execute("SELECT COUNT(*) FROM trips").fetchone()[0]
print(f"车次 {n_trips}")

    # 方式二：df()
df = con.execute("SELECT * FROM agency LIMIT 5").df()
print(df)

    # 方式三：to_arrow 再转（大数据更快）
arrow_tbl = con.execute("SELECT * FROM stop_times LIMIT 1000").arrow()
```

### 18.4.2 处理几何列

`stops` 表的 `geometry` 列是 DuckDB 的 `GEOMETRY` 类型，pandas 读不出来。要转 GeoDataFrame，需要先转 WKT：

```python
import geopandas as gpd

stops_df = con.execute("""
    SELECT * EXCLUDE (geometry), ST_AsText(geometry) AS geometry_wkt
    FROM stops
""").df()

stops_gdf = gpd.GeoDataFrame(
    stops_df.drop(columns=["geometry_wkt"]),
    geometry=gpd.GeoSeries.from_wkt(stops_df["geometry_wkt"]),
    crs="EPSG:4326",
)
print(stops_gdf.head())
```

`EXCLUDE (geometry)` 是 DuckDB 的语法（相当于 `SELECT * FROM ... ` 去掉某列），比手写长列名方便。

注意 CRS 是硬编码的 `EPSG:4326`——因为 GTFS 规范规定站点坐标是 WGS84。如果你要投影，用 `.to_crs()`：

```python
stops_bng = stops_gdf.to_crs(epsg=27700)   # 英国国家格网
```

### 18.4.3 常用查询模式

#### 查某条线路的所有站

```python
route_stops = con.execute("""
    SELECT DISTINCT s.stop_id, s.stop_name, s.stop_lat, s.stop_lon
    FROM stop_times st
    JOIN trips t ON st.trip_id = t.trip_id
    JOIN stops s ON st.stop_id = s.stop_id
    WHERE t.route_id = '25'
    ORDER BY s.stop_name
""").df()
```

#### 统计每个线路的车次数

```python
trips_per_route = con.execute("""
    SELECT r.route_short_name, COUNT(*) AS n_trips
    FROM trips t
    JOIN routes r ON t.route_id = r.route_id
    GROUP BY r.route_short_name
    ORDER BY n_trips DESC
    LIMIT 20
""").df()
```

#### 查某天的活跃服务

```python
active_on_date = con.execute("""
    WITH RECURSIVE dates AS (
        SELECT DATE '2025-06-01' AS d
        UNION ALL SELECT d + INTERVAL 1 DAY FROM dates WHERE d < DATE '2025-06-01'
    )
    SELECT c.service_id
    FROM calendar c
    WHERE DATE '2025-06-01' BETWEEN
          cast(strptime(c.start_date, '%Y%m%d') as date) AND
          cast(strptime(c.end_date, '%Y%m%d') as date)
      AND (CASE isodow(DATE '2025-06-01')
             WHEN 1 THEN c.monday WHEN 2 THEN c.tuesday WHEN 3 THEN c.wednesday
             WHEN 4 THEN c.thursday WHEN 5 THEN c.friday WHEN 6 THEN c.saturday
             WHEN 7 THEN c.sunday END)::int = 1
""").df()
```

这段 SQL 是手写版的服务日解析。City2Graph 内部有等价的 `_build_active_dates` 实现，第 19 章的 `get_od_pairs` 会自动调用它。

---

## 18.5 元数据机制：`city2graph_metadata.json`

### 18.5.1 为什么需要元数据

GTFS 格式本身不记录"这张表是怎么来的"。对一个从运营商下载的 feed，这没关系——它就是原始数据。但对 City2Graph **生成的** feed（第 20 章），有些信息必须保留：

| 需要记录的信息 | 为什么重要 |
|---------------|-----------|
| 生成模型（simple-v1） | 复现结果时要知道用了哪套默认假设 |
| 采用的速度、班次间隔、服务窗口 | 分析结论依赖这些值，必须可查 |
| 哪些值来自用户、哪些来自 OSM 标签、哪些用了默认值 | 判断结果可信度的依据 |
| 被排除的 OSM relation 及原因 | 排查"为什么某个线路没出现" |
| 检索上下文（时间戳、endpoint、过滤条件） | 数据快照的可追溯性 |

如果只导出 GTFS 表，这些信息就丢了。所以 City2Graph 把元数据作为 JSON 文件塞进 zip：

```python
_METADATA_FILENAME = "city2graph_metadata.json"
```

### 18.5.2 元数据的表结构

保存时元数据是一个 DataFrame，列定义在 `schema.py`：

```python
_METADATA_COLUMNS = ["table_name", "record_id", "field", "kind", "source", "value", "details"]
```

| 列 | 含义 | 典型值 |
|----|------|--------|
| `table_name` | 记录类别 | `assumptions`、`operation_source`、`source` |
| `record_id` | 记录 ID | `generation`、`service:local`、`source:osm` |
| `field` | 字段名 | `speed_kph`、`headway_secs`、`start_time` |
| `kind` | 值的来源类型 | `user`、`source`、`default`、`generated`、`estimated`、`ignored` |
| `source` | 具体来源 | `simple-v1`、`osm`、用户 |
| `value` | 实际采用的值 | `"20.0"`、`"900"` |
| `details` | 解释文本 | "Unverified modelling assumption" 等 |

`kind` 的取值直接对应"值从哪来"的优先级链：

```text
用户显式输入  >  可解释的 source 值  >  默认值
   (user)          (source)             (default)
```

### 18.5.3 恢复过程

`_restore_metadata` 把 JSON 解析回 DataFrame：

```python
def _restore_metadata(con: duckdb.DuckDBPyConnection, content: str | bytes) -> None:
    frame = pd.read_json(io.StringIO(text), orient="records")
    # 校验列齐全后写入 _city2graph_metadata 表
    ...
```

恢复后，`get_gtfs_summary` 就能读到完整的生成历史。这就是文档里"survives GTFS save/load"的含义：**你把 feed 存成 zip、拷到另一台机器、再加载，假设记录依然跟着走**。

### 18.5.4 关闭元数据

`include_metadata=False` 时：

```python
con_clean = c2g.load_gtfs("data/generated.zip", include_metadata=False)
print(sorted(r[0] for r in con_clean.execute("SHOW TABLES").fetchall()))
```

结果里没有 `_city2graph_metadata` 表。此时调用 `get_gtfs_summary` 会失败：

```text
ValueError: generation metadata is unavailable or predates effective records
```

因为这个报告完全依赖元数据。要在"干净"feed 上做统计，直接用 SQL 查表即可。

### 18.5.5 元数据与隐私

元数据里记录了 `endpoint`、`timeout`、`retrieved_at` 等检索信息，但**不含任何密钥或凭据**——City2Graph 只访问公开的 Overpass API，不需要认证。所以共享带元数据的 feed 是安全的。

---

## 18.6 API 详解：`get_gtfs_summary`

### 18.6.1 函数签名

```python
city2graph.transportation.get_gtfs_summary(
    con: duckdb.DuckDBPyConnection,
) -> dict[str, pandas.DataFrame]
```

参数只有一个连接，返回一个**字典**，包含四张 DataFrame：

| 键 | 内容 |
|----|------|
| `summary` | 一行总览：模型、日期范围、线路数、站点数、期望班次、速度范围等 |
| `assumptions` | 采用的值清单，含来源类型、单位、理由、证据等级 |
| `services` | 每个日期、每个服务时段的活跃状态与班次数 |
| `edges` | 站间连边的遍历次数（有向），带 `start_date` / `end_date` |

### 18.6.2 summary 的列

`_feed_summary` 构造这一行，字段完整列表：

```python
row = {
    "model": values["model"],
    "start_date": start,
    "end_date": end,
    "service_days": days,
    "route_count": services["route_id"].nunique(),
    "pattern_count": services["pattern_id"].nunique(),
    "stop_count": len(con.table("stops").df()),
    "expected_departures": total,
    "mean_daily_departures": total / days,
    "min_speed_kph": speeds.min() if not speeds.empty else pd.NA,
    "max_speed_kph": speeds.max() if not speeds.empty else pd.NA,
    "specified_pattern_count": service_input["value"].eq("specified").sum(),
    "completed_pattern_count": service_input["value"].eq("completed").sum(),
    "excluded_relation_count": values["excluded_relation_count"],
}
```

逐个解释：

| 列 | 类型 | 含义 |
|----|------|------|
| `model` | string | 生成模型名，通常是 `"simple-v1"` |
| `start_date` | string | 服务期起始日 `YYYYMMDD` |
| `end_date` | string | 服务期结束日 |
| `service_days` | Int64 | 日历年跨度天数（**含停运日**） |
| `route_count` | Int64 | 线路数 |
| `pattern_count` | Int64 | 停站模式数（一条线路的上下行算两个模式） |
| `stop_count` | Int64 | 站点总数 |
| `expected_departures` | Float64 | 整个服务期的期望发车次数 |
| `mean_daily_departures` | Float64 | 日均发车次数 |
| `min_speed_kph` | Float64 | 采用的最低速度（仅未计时路段） |
| `max_speed_kph` | Float64 | 采用的最高速度 |
| `specified_pattern_count` | Int64 | 显式指定服务的模式数 |
| `completed_pattern_count` | Int64 | 由默认值补全的模式数 |
| `excluded_relation_count` | Int64 | 被排除的 OSM relation 数 |

两个容易误读的字段：

**`service_days` 包含停运日**。文档明确写了"Daily averages include closed dates between the bounds"。所以一个 7 天窗口里若有 1 天全部停运，`service_days` 仍是 7，`mean_daily_departures` 会被拉低。

**`min_speed_kph` / `max_speed_kph` 只统计"未计时路段"采用的速度**。如果所有路段都有显式时间，这两个值是 `pd.NA`。

### 18.6.3 services 的列

`_generation_report` 里定义了固定列序：

```python
columns = [
    "date", "weekday", "pattern_id", "route_id", "direction_id", "route_type",
    "service_id", "trip_id", "departure_time", "start_time", "end_time",
    "headway_secs", "group_headway_secs", "exact_times", "departures",
    "active_days", "service_group_id", "group_pattern_count", "frequency_scope",
    "service_dates", "record_id",
]
```

关键字段：

| 列 | 含义 |
|----|------|
| `date` | 日期 `YYYYMMDD` |
| `weekday` | 星期几（英文全名） |
| `departures` | 当天班次数（`Float64`，因为频率式可能是小数） |
| `active_days` | 该服务当天是否活跃（0/1） |
| `headway_secs` | 频率间隔（固定班次时为空） |
| `exact_times` | 0 / 1 |
| `frequency_scope` | 频率适用范围 |
| `service_dates` | 服务的日期列表（JSON 字符串） |

类型规则：计数与整数列为 `Int64`（可空），班次数与速度类为 `Float64`，ID/日期/时刻为 `string`。

### 18.6.4 assumptions 的列

在 `_generation_report` 里加工后，assumptions 多了三列：

```python
assumptions["unit"] = assumptions["field"].map(...)
assumptions["reason"] = assumptions["details"].map(_readable_reason)
assumptions["evidence"] = assumptions.apply(...)
```

| 列 | 含义 |
|----|------|
| `field` | 参数名 |
| `value` | 采用值 |
| `kind` | 来源类型（user/source/default/estimated/ignored/generated） |
| `unit` | 单位（`s`、`km/h`、`m` 等） |
| `reason` | 人类可读的理由 |
| `evidence` | 证据等级 |

`evidence` 的取值映射很有信息量：

```python
{
    "user": "Explicit input; not independently verified",
    "source": "Source information; not independently verified",
    "estimated": "Derived estimate; inspect the recorded method",
    "generated": "Generated identifier, selection or metadata",
    "ignored": "Not adopted",
}
```

对 `default` 类型，会从注册表里取 `evidence`，大多数是 `"Unverified modelling assumption"`。

这个设计的意义是：**报告从不假装自己是准确的**。它明确告诉你哪些值是假设、哪些没被验证过。这在学术使用中很重要——你可以在论文里引用"City2Graph 的 simple-v1 模型假设地面公交 20 km/h"，而不是声称"该城市公交平均速度 20 km/h"。

### 18.6.5 edges 的列

`edges` 是站间连边的遍历次数统计，由 `_travel_summary_edges(con, directed=True)` 生成，再补上 `start_date` / `end_date`：

```python
edges = edges.copy()
for field in ("start_date", "end_date"):
    edges[field] = pd.Series(summary.loc[0, field], index=edges.index, dtype="string")
```

所以它和 `travel_summary_graph` 的边表结构相同（`travel_time_sec`、`frequency` 等），多两列日期。第 19 章会详细讲这些字段的来源。

### 18.6.6 使用示例

```python
import city2graph as c2g

con = c2g.load_gtfs("data/generated_tokyo.zip")
report = c2g.get_gtfs_summary(con)

print(report["summary"].T)   # 转置后更易读
```

```text
                                   0
model                       simple-v1
start_date                   20261104
end_date                     20261110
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

解读：这是一个用默认值补全了全部 310 个模式的合成 feed，7 天服务期，日均 1.3 万班次，速度取 10–60 km/h 的默认区间，有 23 个 OSM relation 被排除。

查看假设：

```python
assumptions = report["assumptions"]
print(assumptions[["field", "value", "unit", "kind"]].head(10))
```

```text
          field  value  unit        kind
0    speed_kph   20.0  km/h     default
1  headway_secs  900.0     s     default
2    start_time  06:00:00   None  default
3      end_time  22:00:00   None  default
...
```

查看被排除的 relation（这是排查"线路缺失"的第一手材料）：

```python
excluded = assumptions[assumptions["kind"] == "ignored"]
print(excluded[["record_id", "field", "reason"]])
```

---

## 18.7 完整示例：从 zip 到图表

### 18.7.1 加载与体检

```python
from pathlib import Path
import city2graph as c2g

gtfs_path = Path("data/london_gtfs.zip")
con = c2g.load_gtfs(gtfs_path)

    # 1. 表清单
tables = sorted(r[0] for r in con.execute("SHOW TABLES").fetchall())
print("加载的表:", tables)

    # 2. 规模体检
import pandas as pd

sizes = pd.DataFrame([
    {"table": t, "rows": int(con.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0])}
    for t in tables
])
print(sizes)
```

```text
加载的表: ['agency', 'calendar', 'calendar_dates', 'feed_info', 'frequencies',
          'routes', 'shapes', 'stop_times', 'stops', 'trips']
      table    rows
0    agency      56
1  calendar     576
2  routes      1087
3   stops     24745
4   trips    488935
5 stop_times 17807603
...
```

### 18.7.2 站点地图

```python
import geopandas as gpd
import matplotlib.pyplot as plt
import contextily as ctx

stops_df = con.execute("""
    SELECT * EXCLUDE (geometry), ST_AsText(geometry) AS geometry_wkt
    FROM stops
""").df()

stops_gdf = gpd.GeoDataFrame(
    stops_df.drop(columns=["geometry_wkt"]),
    geometry=gpd.GeoSeries.from_wkt(stops_df["geometry_wkt"]),
    crs="EPSG:4326",
).to_crs(epsg=27700)

ax = stops_gdf.plot(figsize=(10, 10), markersize=1, color="#2E86AB")
ctx.add_basemap(
    ax,
    crs=stops_gdf.crs,
    source="https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}",
)
plt.title("伦敦公共交通站点分布")
plt.axis("off")
plt.show()
```

### 18.7.3 检查数据质量

```python
    # 空几何站点
n_null_geom = con.execute("SELECT COUNT(*) FROM stops WHERE geometry IS NULL").fetchone()[0]
print(f"几何为空的站点: {n_null_geom}")

    # 非法坐标
n_bad = con.execute("""
    SELECT COUNT(*) FROM stops
    WHERE try_cast(stop_lat AS DOUBLE) NOT BETWEEN -90 AND 90
       OR try_cast(stop_lon AS DOUBLE) NOT BETWEEN -180 AND 180
""").fetchone()[0]
print(f"非法坐标站点: {n_bad}")

    # 缺失必需列
for table, cols in [
    ("agency", ["agency_name", "agency_url", "agency_timezone"]),
    ("routes", ["route_id", "route_type"]),
    ("trips", ["route_id", "service_id", "trip_id"]),
]:
    actual = {r[0] for r in con.execute(f"DESCRIBE {table}").fetchall()}
    missing = [c for c in cols if c not in actual]
    if missing:
        print(f"{table} 缺少列: {missing}")
```

### 18.7.4 时段分布直方图

```python
hourly = con.execute("""
    SELECT 
        try_cast(split_part(departure_time, ':', 1) AS INT) % 24 AS hour,
        COUNT(*) AS departures
    FROM stop_times
    WHERE departure_time IS NOT NULL AND departure_time <> ''
      AND stop_sequence = '1'
    GROUP BY hour
    ORDER BY hour
""").df()

hourly.plot(x="hour", y="departures", kind="bar", figsize=(12, 4), legend=False,
            title="伦敦公交发车时段分布（首站）")
plt.xlabel("小时")
plt.ylabel("发车次数")
plt.show()
```

`% 24` 是为了把 `25:30` 这类跨零点时刻归到 1 点。

---

## 18.8 加载期间的校验：什么时候查、查什么

### 18.8.1 一个关键区分

`load_gtfs` **不做完整校验**。它只做三件轻量的事：

| 检查 | 触发条件 | 严重程度 |
|------|----------|----------|
| zip 可读 | 打开时 | 失败返回空连接（不抛异常） |
| 有 `.txt` 文件 | 遍历后 | 失败返回空连接 |
| `stops` 有 `stop_lat` / `stop_lon` 列 | 物化几何时 | 缺列则跳过几何构造 |

真正的完整校验（`_validate_tables`）发生在两个地方：

1. **`create_gtfs` 生成时**（第 20 章）
2. **`save_gtfs` 导出时**

这两个时机都是"写"操作，而 `load_gtfs` 是"读"操作。设计上的理由是：**读的时候要宽容，写的时候要严格**。运营商发布的 feed 可能有各种小毛病，读取时不该因为一个非关键字段的类型问题就拒绝整个 feed。

### 18.8.2 完整校验检查什么

`_validate_tables` 的检查项：

```python
required_tables = {"agency", "stops", "routes", "trips", "stop_times"}
if missing := required_tables - tables.keys():
    issues.append(f"missing tables {sorted(missing)}")
if not ({"calendar", "calendar_dates"} & tables.keys()):
    issues.append("supply calendar or calendar_dates")
```

| 检查类别 | 具体内容 |
|----------|----------|
| 必需表 | `agency`、`stops`、`routes`、`trips`、`stop_times` 缺一不可 |
| 日历表 | `calendar` 与 `calendar_dates` 至少有一个 |
| 列完整性 | 每张表按 `_REQUIRED` 检查必需列 |
| 主键唯一 | 按 `_KEYS` 检查 `(trip_id, stop_sequence)` 等组合是否重复 |
| 非空 | 五张必需表不得为空 |
| 外键 | `stop_times.stop_id` 必须在 `stops` 里，`trips.route_id` 必须在 `routes` 里 |
| 服务引用 | `trips.service_id` 必须在 `calendar` 或 `calendar_dates` 里 |
| 元数据 | agency 时区唯一且合法、route 有名称与合法 `route_type`、站点坐标范围 |
| 时刻表 | 到发时刻单调、端点必须有时刻、每趟车至少两站、不能混用 `exact_times` |
| 可选表 | `shapes` 点序、`stop_times` 层级、`pathways` 引用 |

外键检查的实现值得一提：

```python
reference_ids = {
    (target, key): set(tables.get(target, pd.DataFrame()).get(key, []))
    for target, key in set(_REFERENCES.values())
}
for name, frame in tables.items():
    for field, (target, key) in _REFERENCES.items():
        if field not in frame or (name == target and field == key):
            continue
        values = set(frame[field].dropna()) - {""}
        available = reference_ids[target, key]
        if unresolved := values - available:
            issues.append(f"{name}.{field}: unknown {target} IDs {sorted(unresolved)}")
```

它把所有外键关系先转成"可用 ID 集合"，再逐个字段做集合差。这样一次能报出所有悬空引用，而不是遇到第一个就中断。

### 18.8.3 校验失败的形态

所有问题收集完后一次性抛出：

```python
def _fail(issues: list[str]) -> None:
    if issues:
        raise ValueError("Invalid transport data:\n- " + "\n- ".join(issues))
```

所以你会看到这样的错误：

```text
ValueError: Invalid transport data:
- missing tables ['agency']
- trips.service_id: unknown services ['S99']
- stop_times.stop_sequence: expected non-negative integers
```

这种"一次报全"的风格对修数据很友好。

---

## 18.9 注意事项与常见错误

### 18.9.1 加载相关

| 现象 | 原因 | 解决 |
|------|------|------|
| `load_gtfs` 返回空连接，无报错 | zip 损坏或无 `.txt` | 检查文件，看日志（`logger.exception`） |
| `RuntimeError: DuckDB spatial extension is required` | 无法加载 spatial 扩展 | 联网后手动 `INSTALL spatial` |
| `Table with name trips does not exist` | feed 里没有该表 | `SHOW TABLES` 确认 |
| `stops` 表没有 `geometry` 列 | 坐标列缺失或全非法 | 检查 `stop_lat` / `stop_lon` |
| `get_gtfs_summary` 抛 metadata 错误 | feed 无元数据 | 用 `include_metadata=True` 重新加载，或改用 SQL |

### 18.9.2 数据质量相关

| 现象 | 原因 | 排查 |
|------|------|------|
| 站点很多但图很小 | `location_type` 混用，车站被当站点 | 按 `location_type` 过滤 |
| 时段分布有两个峰 | 跨零点时刻被截断 | 用 `% 24` 归并 |
| 某天完全没有服务 | `calendar` 与 `calendar_dates` 冲突 | 打印 `_active_dates` 检查 |
| 班次数量异常大 | `frequencies` 被重复展开 | 检查 `exact_times` 与时段重叠 |
| 时刻解析失败 | 用了 `datetime.strptime` | 改用 `_time_to_seconds` |

### 18.9.3 zip 内路径问题

有些 feed 的 zip 里带一层目录（`feed/stops.txt`），有些直接平铺（`stops.txt`）。`load_gtfs` 用 `rsplit("/", 1)[-1]` 兼容两种，但如果你自己写解压逻辑要注意这一点。

另外，zip 里有时会有 macOS 的 `__MACOSX/` 目录和 `.DS_Store` 文件。`load_gtfs` 只认 `.txt`，所以这些不会造成影响。

### 18.9.4 内存与性能

| 场景 | 建议 |
|------|------|
| 只用几列 | 用 SQL 只 `SELECT` 需要的列，别 `SELECT *` |
| 反复查同一张大表 | 考虑 `CREATE TABLE ... AS SELECT` 物化中间结果 |
| 导出大表 | 用 `.arrow()` 或 `COPY ... TO 'x.parquet'` |
| 多个 feed 对比 | 每个 feed 一个连接，或用 `ATTACH` |

`stop_times` 是最耗资源的表。如果只需要某天的数据，先用 `calendar` 过滤出 `service_id`，再查 `stop_times`：

```python
con.execute("""
    CREATE TEMP TABLE _svc AS
    SELECT service_id FROM calendar
    WHERE '20250601' BETWEEN start_date AND end_date AND saturday = '1'
""")
one_day = con.execute("""
    SELECT st.* FROM stop_times st
    JOIN trips t USING (trip_id)
    WHERE t.service_id IN (SELECT service_id FROM _svc)
""").df()
```

### 18.9.5 与 City2Graph 其他函数的关系

| 你手上的对象 | 能传给谁 |
|-------------|---------|
| `load_gtfs` 返回的连接 | `get_od_pairs`、`travel_summary_graph`、`get_gtfs_summary`、`save_gtfs` |
| `create_gtfs` 返回的连接 | 同上，且 `get_gtfs_summary` 一定可用 |
| `load_osm_transport` 返回的连接 | 同上 |
| `load_gbfs` 返回的连接 | 共享单车数据，与 GTFS 不同的分析路径（第 21 章） |

注意 `get_gtfs_summary` 只对**生成型 feed**（`create_gtfs` 或 `load_osm_transport` 产的）有完整意义。对运营商 feed 调用会抛出缺少元数据的错误。

---

## 18.10 小结

### 18.10.1 核心要点

| 主题 | 要点 |
|------|------|
| GTFS 本质 | zip 内的 CSV 集合，靠 ID 链连接；`stop_times` 是最大表 |
| 表关系 | agency → routes → trips → stop_times；service_id 关联 calendar；stop_id 关联 stops |
| DuckDB 选择 | 列式存储 + SQL + spatial 扩展，撑住千万行 stop_times |
| 加载行为 | 全部列先读成字符串，后续 `try_cast`；坐标非法不丢行只置空几何 |
| 失败语义 | zip 损坏/无 txt 时返回空连接并记日志，**不抛异常** |
| 元数据 | `city2graph_metadata.json` 记录生成假设；`include_metadata` 控制是否恢复 |
| 摘要报告 | `summary`/`assumptions`/`services`/`edges` 四张表；字段类型稳定 |
| 校验时机 | `create_gtfs` 与 `save_gtfs` 严格校验；`load_gtfs` 宽容 |
| 时间表示 | `HH:MM:SS` 小时可超 23；统一转"服务日秒数" |

### 18.10.2 常用 SQL 速查

| 目的 | SQL 片段 |
|------|----------|
| 看表 | `SHOW TABLES` |
| 看列 | `DESCRIBE stops` |
| 看行数 | `SELECT COUNT(*) FROM trips` |
| 站点转 WKT | `SELECT ST_AsText(geometry) FROM stops` |
| 线路站序 | `JOIN stop_times ON trips ON stops ORDER BY stop_sequence` |
| 每日活跃服务 | 见 18.4.3 节 |
| 导出 | `COPY (SELECT ...) TO 'x.parquet' (FORMAT PARQUET)` |

### 18.10.3 下一章预告

第 19 章把本章的连接变成图。两个核心函数：`get_od_pairs` 输出"每个实际发生的站间出行"的记录表（带日期、时刻、耗时）；`travel_summary_graph` 把这些记录聚合成"站间加权图"（边长是平均耗时，边权是发车频次）。难点在于：如何在千万行 `stop_times` 上高效地做"相邻站配对"、如何处理缺失时刻、如何把 `frequencies` 展开成班次数、以及"服务水平"到底该怎么定义。

---

## 18.11 延伸练习

1. **多 feed 对比**：下载两个不同城市的 GTFS feed，写脚本对比它们的表规模、站间距分布、平均站间距、`stop_times` 行数/车次比，体会不同城市的公交网络形态差异。

2. **跨零点处理**：找出 feed 里所有 `departure_time` 小时数 ≥ 24 的记录，统计它们的分布，并验证 `% 24` 归并后时段直方图是否连续。

3. **服务日历可视化**：对某个 `service_id`，画出整个服务期内的"活跃/停运"日历热力图（行=周，列=星期几），观察节假日停运模式。

4. **站点层级分析**：统计 `location_type` 的分布，对比"只用 `location_type=0`"与"用全部站点"两种口径下的站点数差异，估算混合口径会带来多少重复节点。

5. **元数据考古**：加载一个 City2Graph 生成的 feed，把 `assumptions` 表按 `kind` 分组统计，找出"有多少参数是默认值补全的"，并思考这些默认值对结论的影响方向。

---

## 18.12 进阶：GTFS 表关系的 SQL 实战

### 18.12.1 从一条线路还原完整链路

问题：给定线路编号 `25`，列出它的全部停站、每站的到达时刻、以及所服务的日期范围。

这需要把六张表串起来：

```python
route_detail = con.execute("""
    WITH r AS (
        SELECT route_id, route_short_name, route_long_name, route_type
        FROM routes WHERE route_short_name = '25'
    ),
    t AS (
        SELECT t.trip_id, t.route_id, t.service_id, t.direction_id
        FROM trips t JOIN r USING (route_id)
    ),
    st AS (
        SELECT st.trip_id, st.stop_id, try_cast(st.stop_sequence AS INT) AS seq,
               st.arrival_time, st.departure_time
        FROM stop_times st JOIN t USING (trip_id)
    ),
    s AS (
        SELECT stop_id, stop_name, try_cast(stop_lat AS DOUBLE) AS lat,
               try_cast(stop_lon AS DOUBLE) AS lon
        FROM stops
    ),
    c AS (
        SELECT service_id, min(start_date) AS d0, max(end_date) AS d1,
               sum(CAST(monday AS INT) + CAST(tuesday AS INT) + CAST(wednesday AS INT)
                 + CAST(thursday AS INT) + CAST(friday AS INT) + CAST(saturday AS INT)
                 + CAST(sunday AS INT)) AS active_weekdays
        FROM calendar GROUP BY service_id
    )
    SELECT t.direction_id, st.seq, s.stop_name, st.arrival_time, st.departure_time,
           c.d0, c.d1, c.active_weekdays
    FROM st
    JOIN s USING (stop_id)
    JOIN t USING (trip_id)
    LEFT JOIN c USING (service_id)
    ORDER BY t.direction_id, st.seq
    LIMIT 40
""").df()
print(route_detail)
```

这个查询展示了 GTFS 分析的两个基本动作：**沿 ID 链 join** 与 **cast 字符串到数值**（因为 `load_gtfs` 全部读成 VARCHAR）。

### 18.12.2 计算站间平均耗时（不依赖 City2Graph）

```python
avg_leg = con.execute("""
    WITH legs AS (
        SELECT st.trip_id, st.stop_id, st.next_stop_id,
               st.departure_time_sec, st.next_arrival_time_sec
        FROM _stop_time_legs st
        WHERE st.exclusion IS NULL
    )
    SELECT stop_id, next_stop_id,
           avg(next_arrival_time_sec - departure_time_sec) AS mean_sec,
           count(*) AS n
    FROM legs
    GROUP BY stop_id, next_stop_id
    ORDER BY n DESC
    LIMIT 10
""").df()
```

注意这段 SQL 依赖內部表 `_stop_time_legs`，它只在 `get_od_pairs` / `travel_summary_graph` 的上下文里存在。要自己写这类查询，先调用一次 `travel_summary_graph` 把表建好（或者在上下文管理器里用 `_stop_time_legs`）。这条路径适合探索性分析，不适合生产代码——内部表名可能变。

生产代码的等价做法是用 `travel_summary_graph` 直接拿聚合结果：

```python
nodes, edges = c2g.travel_summary_graph(con)
top = edges.nlargest(10, "frequency")[["travel_time_sec", "frequency"]]
print(top)
```

### 18.12.3 检查服务日历的覆盖情况

```python
cal_stats = con.execute("""
    WITH base AS (
        SELECT service_id, start_date, end_date,
               CAST(monday AS INT) + CAST(tuesday AS INT) + CAST(wednesday AS INT)
             + CAST(thursday AS INT) + CAST(friday AS INT) + CAST(saturday AS INT)
             + CAST(sunday AS INT) AS weekdays
        FROM calendar
    )
    SELECT
        count(*) AS n_services,
        sum(CASE WHEN weekdays = 0 THEN 1 ELSE 0 END) AS never_active,
        sum(CASE WHEN weekdays = 7 THEN 1 ELSE 0 END) AS daily,
        min(start_date) AS earliest,
        max(end_date) AS latest
    FROM base
""").df()
print(cal_stats)
```

`never_active` 大于 0 说明有服务模式一周七天全为 0——这种服务永远不会激活，对应的 trips 是死数据。这在手工编辑的 feed 里很常见。

### 18.12.4 找出"只有站没有车"的站点

```python
orphan_stops = con.execute("""
    SELECT s.stop_id, s.stop_name
    FROM stops s
    LEFT JOIN (SELECT DISTINCT stop_id FROM stop_times) t USING (stop_id)
    WHERE t.stop_id IS NULL
    LIMIT 20
""").df()
print(f"未被任何车次使用的站点 {len(orphan_stops)} 个")
print(orphan_stops.head())
```

在官方 feed 里这类站点通常是 `location_type=2/3/4` 的出入口与节点；在合成 feed 里则可能表示站序解析失败。

---

## 18.13 进阶：数据质量剖面

### 18.13.1 一张表看完 feed 健康度

```python
import pandas as pd

def feed_profile(con) -> pd.DataFrame:
    q = lambda s: con.execute(s).fetchone()[0]
    return pd.DataFrame([{
        "agencies": q("SELECT COUNT(*) FROM agency"),
        "routes": q("SELECT COUNT(*) FROM routes"),
        "trips": q("SELECT COUNT(*) FROM trips"),
        "stops": q("SELECT COUNT(*) FROM stops"),
        "stop_times": q("SELECT COUNT(*) FROM stop_times"),
        "stops_with_geom": q("SELECT COUNT(*) FROM stops WHERE geometry IS NOT NULL"),
        "stops_null_coord": q("SELECT COUNT(*) FROM stops WHERE geometry IS NULL"),
        "services": q("SELECT COUNT(DISTINCT service_id) FROM trips"),
        "avg_stops_per_trip": q("SELECT AVG(n) FROM (SELECT COUNT(*) AS n FROM stop_times GROUP BY trip_id)"),
    }]).T.rename(columns={0: "value"})

print(feed_profile(con))
```

几个判读经验：

| 指标 | 健康范围 | 异常含义 |
|------|----------|----------|
| `stops_null_coord` | 0–2% | 高说明坐标质量差 |
| `avg_stops_per_trip` | 8–30 | 过小说明站序被截断 |
| `stop_times / trips` | 8–25 | 过小说明停站记录缺失 |
| `services` | 数十到数千 | 过少说明日历未展开 |

### 18.13.2 站间距分布

```python
dist = con.execute("""
    WITH legs AS (
        SELECT s1.geometry AS g1, s2.geometry AS g2
        FROM _stop_time_legs st
        JOIN _stops_for_graph s1 ON st.stop_id = s1.stop_id
        JOIN _stops_for_graph s2 ON st.next_stop_id = s2.stop_id
        WHERE st.exclusion IS NULL
    )
    SELECT ST_Distance(g1, g2) AS deg
    FROM legs
""").df()
dist["km"] = dist["deg"] * 111.0   # 经纬度粗略换算
print(dist["km"].describe(percentiles=[0.05, 0.5, 0.95]))
```

公交站间距的常识范围是 300–800 米。若 95 分位超过 5 公里，通常表示该 feed 里包含铁路或长途线路（站间距本来就大），或者是站序有误。

注意这里用 `_stops_for_graph` 临时表，它由 `_ensure_stops_geometry` 创建，同样属于内部结构。稳健做法是在 Python 侧用 GeoPandas 算：

```python
import geopandas as gpd
stops_gdf = gpd.GeoDataFrame(
    con.execute("SELECT * EXCLUDE (geometry), ST_AsText(geometry) AS wkt FROM stops").df()
).assign(geometry=lambda d: gpd.GeoSeries.from_wkt(d["wkt"], crs="EPSG:4326"))
```

### 18.13.3 时刻表的单调性抽查

虽然 `_validate_schedule` 在生成时会检查，但 `load_gtfs` 不做。手动抽查很重要：

```python
bad = con.execute("""
    WITH parsed AS (
        SELECT trip_id, try_cast(stop_sequence AS INT) AS seq,
               time_to_seconds(CAST(arrival_time AS VARCHAR)) AS arr,
               time_to_seconds(CAST(departure_time AS VARCHAR)) AS dep
        FROM stop_times
    ), ordered AS (
        SELECT trip_id, seq, arr, dep,
               lag(dep) OVER (PARTITION BY trip_id ORDER BY seq) AS prev_dep,
               lag(arr) OVER (PARTITION BY trip_id ORDER BY seq) AS prev_arr
        FROM parsed
    )
    SELECT trip_id, seq, prev_dep, arr
    FROM ordered
    WHERE (dep < arr) OR (prev_dep IS NOT NULL AND arr < prev_dep)
    LIMIT 20
""").df()
print(f"时刻异常示例 {len(bad)} 条")
print(bad)
```

这里用到了 `time_to_seconds` 这个 UDF——它在 `_ensure_graph_sql_support` 里注册，所以只要 `load_gtfs` 成功返回，这个函数就可用。

### 18.13.4 跨零点时刻的处理验证

```python
late = con.execute("""
    SELECT departure_time, COUNT(*) AS n
    FROM stop_times
    WHERE try_cast(split_part(departure_time, ':', 1) AS INT) >= 24
    GROUP BY departure_time
    ORDER BY n DESC
    LIMIT 10
""").df()
print(f"跨零点时刻种类 {len(late)}")
print(late)
```

如果这个查询返回 0 行，两种可能：该城市确实没有夜班车，或者 feed 把跨零点时刻错写成 `00:30`（丢失了"属于前一天服务日"的语义）。后者会导致 `get_od_pairs` 的耗时计算出现负值。

---

## 18.14 进阶：与生成流程的接口

### 18.14.1 一个连接的三条来路

`load_gtfs` 只是三条入口之一。三条路产出的连接在结构上兼容，但有两个差异点：

| 来源 | 有元数据 | 有 `geometry` 列 | `get_gtfs_summary` 可用 |
|------|----------|-----------------|------------------------|
| `load_gtfs`（运营商 feed） | 否 | 是 | 否（缺元数据） |
| `load_gtfs`（City2Graph 生成后再加载） | 是 | 是 | 是 |
| `create_gtfs` | 是 | 是 | 是 |
| `load_osm_transport` | 是 | 是 | 是 |

差异点一：运营商 feed 没有元数据，`get_gtfs_summary` 会抛错。差异点二：某些极简 feed 可能没有 `stops.stop_lat/lon`，此时 `geometry` 列为空——`load_gtfs` 会跳过几何物化，后续 `travel_summary_graph` 仍能工作（节点几何为空）。

### 18.14.2 保存运营商 feed 会发生什么

`save_gtfs` 会先做完整校验，所以它**可以**用来"清洗"一个不规范的 feed：把不合规的表拦下来。但要注意两点：

1. **未在 `_REQUIRED` 里的表会被拒绝**。如果运营商 feed 带自定义表（如 `route_colors`），保存会报错。
2. **列会被统一转成字符串**。`_text_frame` 会把所有值转文本，数值格式可能变化（如 `1.0` 变 `"1.0"`）。

所以"加载 → 保存"不是无损往返：它是一个**规范化**过程。需要保留原始字节时，直接复制 zip，不要过一遍 City2Graph。

### 18.14.3 内存数据库的边界

`load_gtfs` 用 `:memory:` 数据库。这意味着：

| 特性 | 影响 |
|------|------|
| 进程结束即丢 | 长期存储必须 `save_gtfs` |
| 不共享 | 多进程各持一份，无法复用缓存 |
| 大小受内存限制 | 全国级 feed 可能吃紧 |
| 支持 `ATTACH` | 可以挂载磁盘数据库做混合查询 |

若确实需要持久化工作库，可以在 `load_gtfs` 之外自己建连接：

```python
import duckdb

con_disk = duckdb.connect("gtfs_work.duckdb")
    # 把内存库的表拷过去
con_mem = c2g.load_gtfs("data/london.zip")
for table in [r[0] for r in con_mem.execute("SHOW TABLES").fetchall()]:
    con_disk.execute(f"CREATE OR REPLACE TABLE {table} AS SELECT * FROM con_mem.{table}")
```

`FROM con_mem.table` 这种跨库引用是 DuckDB 的特性，可以直接从一个连接读另一个连接的表。

### 18.14.4 与 Overture Maps 数据的边界

一个常见混淆：Overture 的 transportation 图层里也有"道路""线段"，能不能当 GTFS 用？

不能。文档在 `creating_gtfs.md` 的 FAQ 里写得很明确：

```text
Not currently. Overture Maps transportation data describes physical infrastructure and
does not provide complete public transport routes with ordered station calls and
operating patterns. Generation uses OpenStreetMap route relations or your own tables.
```

Overture 描述的是**物理基础设施**（道路几何、车道数、限速），缺少"线路—有序站点—运营模式"这层语义。GTFS 生成需要的是后者，所以只能用 OSM route relation 或自建表。
---

## 18.15 进阶：多 feed 管理与版本对比

### 18.15.1 同时管理多个 feed

比较不同城市或不同版本时，最直接的做法是每个 feed 一个连接：

```python
import city2graph as c2g
from pathlib import Path

feeds = {
    "london_2025": Path("data/london_2025.zip"),
    "london_2026": Path("data/london_2026.zip"),
    "tokyo": Path("data/tokyo.zip"),
}
cons = {name: c2g.load_gtfs(path) for name, path in feeds.items()}

for name, con in cons.items():
    n = con.execute("SELECT COUNT(*) FROM trips").fetchone()[0]
    print(f"{name}: {n} 车次")
```

每个连接是独立的内存数据库，互不干扰。缺点是内存占用线性增长——三个大型 feed 可能吃掉几个 GB。

### 18.15.2 用 ATTACH 合并查询

DuckDB 支持把多个数据库挂到同一个连接里。`:memory:` 库不能直接 ATTACH，但可以把表导成 DuckDB 文件：

```python
import duckdb

    # 把每个 feed 转成独立的 DuckDB 文件
for name, con in cons.items():
    con.execute(f"ATTACH '{name}.duckdb' AS {name}_db")
    for table in [r[0] for r in con.execute("SHOW TABLES").fetchall()]:
        con.execute(f"CREATE TABLE {name}_db.{table} AS SELECT * FROM {table}")
    con.execute(f"DETACH {name}_db")
```

之后就可以跨库 join 了：

```python
con_all = duckdb.connect(":memory:")
for name in feeds:
    con_all.execute(f"ATTACH '{name}.duckdb' AS {name}")

compare = con_all.execute("""
    SELECT 'london_2025' AS feed, COUNT(*) AS trips FROM london_2025.trips
    UNION ALL
    SELECT 'london_2026', COUNT(*) FROM london_2026.trips
    UNION ALL
    SELECT 'tokyo', COUNT(*) FROM tokyo.trips
""").df()
print(compare)
```

这条路径适合"小规模重复分析"，不适合"一次性对比"（导入成本高）。

### 18.15.3 feed 版本差异对比

两个版本的 feed，最关心三件事：线路增减、站点增减、班次变化。

```python
def route_ids(con) -> set[str]:
    return {r[0] for r in con.execute("SELECT route_id FROM routes").fetchall()}

def stop_ids(con) -> set[str]:
    return {r[0] for r in con.execute("SELECT stop_id FROM stops").fetchall()}

old, new = cons["london_2025"], cons["london_2026"]
added_routes = route_ids(new) - route_ids(old)
removed_routes = route_ids(old) - route_ids(new)
added_stops = stop_ids(new) - stop_ids(old)
removed_stops = stop_ids(old) - stop_ids(new)

print(f"线路 +{len(added_routes)} / -{len(removed_routes)}")
print(f"站点 +{len(added_stops)} / -{len(removed_stops)}")
```

注意 `route_id` 未必跨版本稳定——有些运营商每次发布都重新生成 ID。这种情况下要按 `route_short_name` + `agency_id` 匹配，或者按空间重合度匹配。

### 18.15.4 班次变化的量化

```python
def daily_departures(con, date: str) -> int:
    return con.execute("""
        SELECT COUNT(*) FROM stop_times st
        JOIN trips t USING (trip_id)
        JOIN (SELECT service_id FROM calendar
              WHERE ? BETWEEN start_date AND end_date) c USING (service_id)
        WHERE try_cast(st.stop_sequence AS INT) = 1
    """, [date]).fetchone()[0]

d_old = daily_departures(cons["london_2025"], "20250602")
d_new = daily_departures(cons["london_2026"], "20260602")
print(f"日均首站发车 {d_old} -> {d_new} ({d_new / d_old - 1:+.1%})")
```

这个对比的坑在于**日期要对齐星期几**：2025-06-02 是周一，2026-06-02 是周二，两天服务模式不同。正确做法是取"同一星期几"或"整周平均"。

### 18.15.5 feed 元信息的对照

除了表内容，feed 级元信息也值得记录：

```python
def feed_info(con) -> dict:
    if "feed_info" not in {r[0] for r in con.execute("SHOW TABLES").fetchall()}:
        return {}
    row = con.execute("SELECT * FROM feed_info LIMIT 1").df().to_dict("records")
    return row[0] if row else {}

for name, con in cons.items():
    info = feed_info(con)
    print(f"{name}: publisher={info.get('feed_publisher_name')}, "
          f"start={info.get('feed_start_date')}, end={info.get('feed_end_date')}")
```

`feed_info` 里的日期范围是判断"feed 是否过期"的第一手依据。很多分析错误其实源于用了一个三年前的 feed。

### 18.15.6 版本对比的结果固化

对比结果应该落盘，而不是每次重算：

```python
import json
from pathlib import Path

snapshot = {
    "london_2025": {
        "trips": int(old.execute("SELECT COUNT(*) FROM trips").fetchone()[0]),
        "stops": len(stop_ids(old)),
        "routes": len(route_ids(old)),
    },
    "london_2026": {
        "trips": int(new.execute("SELECT COUNT(*) FROM trips").fetchone()[0]),
        "stops": len(stop_ids(new)),
        "routes": len(route_ids(new)),
    },
}
Path("data/feed_snapshots.json").write_text(
    json.dumps(snapshot, ensure_ascii=False, indent=2), encoding="utf-8",
)
print("已记录 feed 快照")
```

这份快照与 `city2graph_metadata.json` 互补：后者记录"生成假设"，前者记录"数据规模"。两者合起来才构成完整的可追溯性。
---

## 18.16 进阶：字符串类型的连锁影响

### 18.16.1 为什么全部读成字符串

`load_gtfs` 用 `all_varchar=True` 读所有列，这个决定有深远的连锁影响，值得单独讲清楚。

理由有三：

| 理由 | 说明 |
|------|------|
| GTFS 的类型不稳定 | 同一个 `stop_sequence` 可能是 `"1"` 也可能是 `"1.0"` |
| 空值表示不统一 | 空字符串、`"NA"`、`"null"` 混用 |
| 自动类型推断会静默丢数据 | DuckDB 若把整列判成 `BIGINT` 而遇到非数字，可能整列变 `VARCHAR` 或丢值 |

统一字符串的代价是：**每次数值运算都要显式 cast**。这不是缺点，而是"让类型转换显式化"的设计。

### 18.16.2 cast 的三种写法

```python
    # 写法一：CAST（标准 SQL）
con.execute("SELECT CAST(stop_lat AS DOUBLE) FROM stops LIMIT 1").fetchone()

    # 写法二：双冒号
con.execute("SELECT stop_lat::DOUBLE FROM stops LIMIT 1").fetchone()

    # 写法三：try_cast（失败返回 NULL，不报错）
con.execute("SELECT try_cast(stop_lat AS DOUBLE) FROM stops LIMIT 1").fetchone()
```

三种写法的差别：

| 写法 | 遇到非法值 | 适用场景 |
|------|-----------|----------|
| `CAST` | 抛异常 | 你确信数据干净 |
| `::` | 抛异常 | 同上，更简短 |
| `try_cast` | 返回 NULL | 数据质量未知时的首选 |

City2Graph 内部大量使用 `try_cast`。例如坐标校验：

```sql
WHEN try_cast(stop_lon AS DOUBLE) BETWEEN -180 AND 180
 AND try_cast(stop_lat AS DOUBLE) BETWEEN -90 AND 90
THEN ST_Point(CAST(stop_lon AS DOUBLE), CAST(stop_lat AS DOUBLE))
```

先用 `try_cast` 判断范围，再用 `CAST` 构造几何——外层已经保证能转成功。

### 18.16.3 整数与浮点的陷阱

`stop_sequence` 是最容易出问题的列。规范要求整数，但实际 feed 里有：

| 实际值 | 问题 | 处理 |
|--------|------|------|
| `"1"` | 正常 | `CAST AS INT` |
| `"1.0"` | 浮点写法 | `CAST AS INT` 失败，需 `try_cast AS DOUBLE` 再取整 |
| `" 1"` | 带空格 | 需 `trim` |
| `"1a"` | 非法 | `try_cast` 返回 NULL |
| 空字符串 | 缺失 | 应排除 |

实践中的稳妥写法：

```python
con.execute("""
    SELECT trip_id, stop_id,
           try_cast(trim(CAST(stop_sequence AS VARCHAR)) AS DOUBLE) AS seq_num
    FROM stop_times
    WHERE try_cast(trim(CAST(stop_sequence AS VARCHAR)) AS DOUBLE) IS NOT NULL
    ORDER BY trip_id, seq_num
    LIMIT 10
""").df()
```

先 `trim` 去空格、再 `try_cast` 成 DOUBLE（兼容 `"1.0"`）、最后按数值排序。排序这一步尤其重要——按字符串排序时 `"10"` 会排在 `"2"` 前面。

### 18.16.4 日期与时刻的解析路径

| 目标 | 输入 | 写法 |
|------|------|------|
| DATE | `"20250601"` | `cast(strptime('20250601', '%Y%m%d') as date)` |
| TIMESTAMP | date + 秒数 | `active_date + to_seconds(sec)` |
| 秒数 | `"08:05:00"` | `time_to_seconds('08:05:00')` |
| 秒数（宽松） | 可能非法 | `_od_time_to_seconds`（返回 NULL） |

`time_to_seconds` 是 `load_gtfs` 注册的 UDF，可直接在 SQL 里用。它支持超过 24 的小时数：

```python
con.execute("SELECT time_to_seconds('25:30:00')").fetchone()   # (91800.0,)
```

而 `_od_time_to_seconds` 是"宽松版"，遇到非法时刻返回 NULL 而不是抛异常。`get_od_pairs` 用宽松版（让坏数据只影响自己的 leg），`travel_summary_graph` 用严格版（让问题早暴露）。

### 18.16.5 一个完整的类型清洗视图

把上述规则打包成一个可复用的视图：

```python
con.execute("""
    CREATE OR REPLACE VIEW v_stop_times_clean AS
    SELECT
        trip_id,
        stop_id,
        try_cast(trim(CAST(stop_sequence AS VARCHAR)) AS DOUBLE) AS seq,
        time_to_seconds(NULLIF(trim(CAST(arrival_time AS VARCHAR)), '')) AS arr_sec,
        time_to_seconds(NULLIF(trim(CAST(departure_time AS VARCHAR)), '')) AS dep_sec
    FROM stop_times
    WHERE try_cast(trim(CAST(stop_sequence AS VARCHAR)) AS DOUBLE) IS NOT NULL
""")
print(con.execute("SELECT * FROM v_stop_times_clean LIMIT 5").df())
```

有了这张视图，后续所有分析都基于干净的类型，不必反复写 cast。视图是逻辑对象，不占存储，查询时才计算。

---

## 18.17 进阶：调试技巧汇编

### 18.17.1 快速定位"表不存在"

```python
from difflib import get_close_matches

actual = [r[0] for r in con.execute("SHOW TABLES").fetchall()]
wanted = "stop_time"
print("实际表:", actual)
if wanted not in actual:
    print("最接近的:", get_close_matches(wanted, actual, n=3))
```

这类小工具在交互式分析里很省时间。

### 18.17.2 查看某张表的真实列

`DESCRIBE` 比 `SELECT * LIMIT 1` 更直接：

```python
cols = con.execute("DESCRIBE stop_times").df()
print(cols[["column_name", "column_type"]])
```

全部是 `VARCHAR` 是正常的（因为 `all_varchar=True`），`GEOMETRY` 只出现在 `stops` 表。

### 18.17.3 抽样检查某列的值分布

```python
con.execute("""
    SELECT stop_sequence, COUNT(*) AS n
    FROM stop_times
    GROUP BY stop_sequence
    ORDER BY n DESC
    LIMIT 15
""").df()
```

如果 `stop_sequence` 的分布里出现 `"1.0"`、`"01"`、`" 1"` 等多种形式，说明该 feed 的类型极不规范，需要先标准化。

### 18.17.4 定位"某趟车只有一站"

```python
single_stop = con.execute("""
    SELECT trip_id, COUNT(*) AS n
    FROM stop_times
    GROUP BY trip_id
    HAVING COUNT(*) < 2
    LIMIT 20
""").df()
print(f"只有单站的 trip {len(single_stop)} 个")
```

这类 trip 在 `travel_summary_graph` 里不会产生任何边（因为需要"下一站"），所以是"死数据"。

### 18.17.5 检查站点坐标是否落在合理范围

```python
con.execute("""
    SELECT
        min(try_cast(stop_lat AS DOUBLE)) AS min_lat,
        max(try_cast(stop_lat AS DOUBLE)) AS max_lat,
        min(try_cast(stop_lon AS DOUBLE)) AS min_lon,
        max(try_cast(stop_lon AS DOUBLE)) AS max_lon
    FROM stops
""").df()
```

如果 `min_lat` 与 `max_lat` 跨越了半个地球，说明数据里混入了错误坐标（常见于 `0,0` 占位点）。一个粗略的合理性检查是看经纬度跨度是否与城市尺度相符。
---

## 18.18 本章速查表

### 18.18.1 函数与对象的对应关系

| 你拿到的对象 | 类型 | 能做什么 |
|-------------|------|----------|
| `load_gtfs` 返回值 | `duckdb.DuckDBPyConnection` | `.execute()`、`.sql()`、`.table()`、`.close()` |
| `get_gtfs_summary` 返回值 | `dict[str, pd.DataFrame]` | 四个键：`summary`/`assumptions`/`services`/`edges` |
| `save_gtfs` 返回值 | `pathlib.Path` | 指向写出的 zip |
| 表清单 | `list[tuple]` | `SHOW TABLES` 的结果 |
| 某表 | `pd.DataFrame` | `.df()` 的结果 |

### 18.18.2 加载失败的四种排查路径

| 现象 | 第一步查什么 | 第二步 |
|------|-------------|--------|
| 返回空连接 | 文件大小是否正常 | zip 是否可解压 |
| 有表但查询报错 | `DESCRIBE table` 看列名 | 是否用了保留字 |
| 有 `stops` 但无几何 | `stop_lat`/`stop_lon` 列是否存在 | 值是否全为非法 |
| `get_gtfs_summary` 抛错 | 是否有 `_city2graph_metadata` | `include_metadata` 是否开启 |

### 18.18.3 五个最常用的 SQL 片段

| 目的 | SQL |
|------|-----|
| 表规模 | `SELECT COUNT(*) FROM trips` |
| 列结构 | `DESCRIBE stops` |
| 站点几何 | `SELECT ST_AsText(geometry) FROM stops` |
| 线路站序 | `SELECT ... FROM stop_times JOIN trips USING (trip_id) ORDER BY stop_sequence` |
| 日期范围 | `SELECT MIN(start_date), MAX(end_date) FROM calendar` |

### 18.18.4 关键常量与文件名

| 常量 | 值 | 用途 |
|------|-----|------|
| `_METADATA_FILENAME` | `city2graph_metadata.json` | 内嵌元数据文件名 |
| `_METADATA` | `_city2graph_metadata` | 元数据表名 |
| `_METADATA_COLUMNS` | 七个列名 | 元数据表结构 |
| `_STOP_GEOMETRY_SQL` | `ST_Point(...)` | 站点几何构造表达式 |
| `_BASE_ACTIVE_DATES_INSERT_SQL` | 递归 CTE | 日历展开 SQL |

### 18.18.5 与相邻章节的边界

| 想知道 | 去哪一章 |
|--------|----------|
| OD 表怎么建图 | 第 17 章 |
| GTFS 怎么变成站间图 | 第 19 章 |
| 没有 GTFS 怎么生成 | 第 20 章 |
| 共享单车数据怎么读 | 第 21 章 |
| 站点等时圈怎么算 | 第 24 章 |

本章的定位是"数据入口"，所以它只负责"把 zip 变成可查询的对象"。所有分析与建模都留给后续章节，这条边界让每一章都能独立阅读。
---

## 18.19 收尾：读 GTFS 的思维方式

GTFS 的学习曲线不在语法，而在"思维方式"的转换。传统表格分析习惯"一张宽表、一行一个实体"；GTFS 是"一组窄表、靠 ID 连接"的规范化结构。掌握这种思维有三个标志：

第一，看到"某条线路有哪些站"这种问题时，第一反应是"join 哪两张表"而不是"筛选哪一列"。站序在 `stop_times`，线路归属在 `trips`，站名在 `stops`——三张表 join 才有完整答案。

第二，看到"某天有几班车"时，意识到这个问题**无法只查一张表**回答。需要 `trips`（车）+ `calendar`/`calendar_dates`（日期）+ `stop_times`（首站过滤）。而且"服务日"与"自然日"不同，跨零点的车次归属前一天。

第三，看到数据异常时，先分清是"表缺失""列缺失""值非法"还是"引用悬空"。这四类问题的排查路径完全不同：表缺失看 zip 内容，列缺失看 `DESCRIBE`，值非法看 `try_cast` 的结果，引用悬空看外键集合差。

这三种思维方式建立起来之后，GTFS 就不再是"一堆难读的 CSV"，而是一个关系清晰、可自由查询的数据库。第 19 章的所有分析，都建立在这个基础上。
---

<div class="chapter-nav">
  <a href="https://znlgis.github.io/gis/tutorial/city2graph/第17章-流动性与OD矩阵建图/" class="chapter-nav__prev">← 上一章</a>
  <a href="https://znlgis.github.io/gis/tutorial/city2graph/" class="chapter-nav__dir">目录</a>
  <a href="https://znlgis.github.io/gis/tutorial/city2graph/第19章-出行时间图与OD对/" class="chapter-nav__next">下一章 →</a>
</div>
