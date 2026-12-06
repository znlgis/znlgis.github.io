---
layout: default
title: City2Graph 教程目录
---

# City2Graph 教程目录

City2Graph 是一个把城市空间数据（建筑、街道、公交 GTFS、OD 矩阵、POI、行政区等）转成**空间图与异构图**的 Python 库，
它打通 GeoPandas、NetworkX、rustworkx 与 PyTorch Geometric，让同一份图既能做空间网络分析，也能直接喂给图神经网络（GNN）。
本教程共 30 章，从安装配置讲到源码扩展与完整实战，覆盖形态学图、交通图、流动性图、邻近图、元路径等全部建图范式。

## 基础篇

- [第01章 City2Graph概述与入门](https://znlgis.github.io/gis/tutorial/city2graph/第01章-City2Graph概述与入门/)
- [第02章 安装与环境配置](https://znlgis.github.io/gis/tutorial/city2graph/第02章-安装与环境配置/)
- [第03章 核心架构与设计理念](https://znlgis.github.io/gis/tutorial/city2graph/第03章-核心架构与设计理念/)
- [第04章 数据模型与GeoDataFrame契约](https://znlgis.github.io/gis/tutorial/city2graph/第04章-数据模型与GeoDataFrame契约/)
- [第05章 数据获取与OvertureMaps](https://znlgis.github.io/gis/tutorial/city2graph/第05章-数据获取与OvertureMaps/)

## 图表示与转换篇

- [第06章 图转换与NetworkX互操作](https://znlgis.github.io/gis/tutorial/city2graph/第06章-图转换与NetworkX互操作/)
- [第07章 PyTorchGeometric转换与异构图](https://znlgis.github.io/gis/tutorial/city2graph/第07章-PyTorchGeometric转换与异构图/)

## 形态学与街道篇

- [第08章 形态学图基础](https://znlgis.github.io/gis/tutorial/city2graph/第08章-形态学图基础/)
- [第09章 形态学图进阶与批量构建](https://znlgis.github.io/gis/tutorial/city2graph/第09章-形态学图进阶与批量构建/)
- [第10章 街道网络建图](https://znlgis.github.io/gis/tutorial/city2graph/第10章-街道网络建图/)
- [第11章 场所图与移动图](https://znlgis.github.io/gis/tutorial/city2graph/第11章-场所图与移动图/)
- [第12章 镶嵌与建筑空间单元](https://znlgis.github.io/gis/tutorial/city2graph/第12章-镶嵌与建筑空间单元/)

## 邻近与拓扑篇

- [第13章 邻近图基础KNN与Delaunay](https://znlgis.github.io/gis/tutorial/city2graph/第13章-邻近图基础KNN与Delaunay/)
- [第14章 邻近图进阶与Waxman图](https://znlgis.github.io/gis/tutorial/city2graph/第14章-邻近图进阶与Waxman图/)
- [第15章 桥接节点与节点分组](https://znlgis.github.io/gis/tutorial/city2graph/第15章-桥接节点与节点分组/)
- [第16章 邻接图与空间权重](https://znlgis.github.io/gis/tutorial/city2graph/第16章-邻接图与空间权重/)
- [第25章 图拓扑操作](https://znlgis.github.io/gis/tutorial/city2graph/第25章-图拓扑操作/)

## 流动性与交通篇

- [第17章 流动性与OD矩阵建图](https://znlgis.github.io/gis/tutorial/city2graph/第17章-流动性与OD矩阵建图/)
- [第18章 GTFS数据模型与加载](https://znlgis.github.io/gis/tutorial/city2graph/第18章-GTFS数据模型与加载/)
- [第19章 出行时间图与OD对](https://znlgis.github.io/gis/tutorial/city2graph/第19章-出行时间图与OD对/)
- [第20章 合成GTFS与OSM公交](https://znlgis.github.io/gis/tutorial/city2graph/第20章-合成GTFS与OSM公交/)
- [第21章 GBFS共享出行数据](https://znlgis.github.io/gis/tutorial/city2graph/第21章-GBFS共享出行数据/)

## 异构图与空间分析篇

- [第22章 元路径建图](https://znlgis.github.io/gis/tutorial/city2graph/第22章-元路径建图/)
- [第23章 网络距离与成本计算](https://znlgis.github.io/gis/tutorial/city2graph/第23章-网络距离与成本计算/)
- [第24章 等时圈与可达性分析](https://znlgis.github.io/gis/tutorial/city2graph/第24章-等时圈与可达性分析/)
- [第26章 图可视化](https://znlgis.github.io/gis/tutorial/city2graph/第26章-图可视化/)

## 机器学习与工程实践篇

- [第27章 图神经网络实战](https://znlgis.github.io/gis/tutorial/city2graph/第27章-图神经网络实战/)
- [第28章 性能优化与大规模图](https://znlgis.github.io/gis/tutorial/city2graph/第28章-性能优化与大规模图/)
- [第29章 开发指南与源码扩展](https://znlgis.github.io/gis/tutorial/city2graph/第29章-开发指南与源码扩展/)
- [第30章 综合实战案例与最佳实践](https://znlgis.github.io/gis/tutorial/city2graph/第30章-综合实战案例与最佳实践/)

## 学习建议

| 目标 | 推荐章节 | 说明 |
|------|----------|------|
| 快速上手建第一张图 | 第01、02、05、13章 | 装好环境后直接用 POI 跑一张 KNN 邻近图 |
| 做城市形态研究 | 第04、08、09、10、12章 | 建筑—街道—镶嵌三类形态学关系 |
| 做公共交通与可达性 | 第18、19、20、23、24章 | GTFS 加载、出行时间图、等时圈 |
| 做异构图 / GNN | 第07、22、27、30章 | 转换到 PyG，加元路径，训练模型 |
| 二次开发与贡献 | 第03、04、29章 | 架构、数据契约、扩展点与测试规范 |

---

共 30 章
