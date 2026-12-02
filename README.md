# 野簿 · 现场记录

现场人员用手机离线记录点位观察和位置，回到网络后仍可核对本机留存的日志。

界面使用 Vue 3 + Vite + TypeScript。业务数据由
`frontend/src/data/` 下的本地数据层提供：首次打开用示例数据播种，之后的登记、筛选与状态流转
结果都持久化在浏览器 `localStorage` 里，刷新或重开浏览器都还在。dev server 已关掉自动打开页面，
启动后按终端打印的地址手工打开。

## 目录结构

```text
.
├── frontend/                 Vue 3 + Vite + TypeScript 前端（唯一运行单元）
│   ├── src/views/WorkbenchView.vue|tsx  全部模块共享工作台
│   ├── src/domain/           每个模块独立数据计算与状态逻辑
│   ├── src/api/local-service.ts   本地数据服务：列表、筛选、动作流转、导出
│   ├── src/data/             模块元数据 / 示例数据 / localStorage 持久化
│   └── vite.config.ts        dev server 配置（open: false，无 /api 代理）
├── .gitignore
└── docker-compose.yml
```

## 启动

```bash
cd frontend
npm ci
npm run dev
```

前端默认监听 `http://127.0.0.1:5173/`，dev server 不会自动打开浏览器，需要自己访问。

生产构建：

```bash
cd frontend
npm run build
```

## 业务模块

| 模块 | 目录 | 业务对象 | 主要字段 |
| --- | --- | --- | --- |
| 观察点位 | `site` | 观察点位 | 点位名称、区域名称、路径编号 |
| 步行路线 | `route` | 步行路线 | 起始点位、终止点位、路段长度 |
| 到访记录 | `visit` | 到访记录 | 到访时刻、观察人员、点位名称 |
| 现场气象 | `weather` | 现场气象 | 云量记录、风力等级、观测时刻 |
| 地表记录 | `surface` | 地表记录 | 地表类型、覆盖程度、观测范围 |
| 采样标记 | `sample` | 采样标记 | 样点编号、采样深度、采样方法 |
| 随手笔记 | `note` | 随手笔记 | 记录地点、观察主题、记录人员 |
| 定位记录 | `location` | 定位记录 | 定位时刻、经纬坐标、定位精度 |
| 照片索引 | `photo` | 照片索引 | 拍摄对象、拍摄时刻、来源设备 |
| 手绘草图 | `sketch` | 手绘草图 | 草图名称、绘制范围、绘制时刻 |
| 物种观察 | `species` | 物种观察 | 物种名称、个体数量、活动迹象 |
| 路况异常 | `hazard` | 路况异常 | 道路名称、通行状况、发现时刻 |
| 随行器材 | `gear` | 随行器材 | 器材编号、校准时刻、电量记录 |
| 草稿整理 | `draft` | 草稿整理 | 草稿标题、修改时刻、对应点位 |
| 日志复核 | `review` | 日志复核 | 记录编号、复核人员、修订说明 |
| 行程汇编 | `bundle` | 行程汇编 | 行程名称、覆盖日期、汇编人员 |
| 交付记录 | `exportlog` | 交付记录 | 导出范围、接收人员、交付时刻 |
| 班次交接 | `shift` | 班次交接 | 出发人员、接替人员、交接地点 |

## 约定

- 所有模块共享 `frontend/src/views/WorkbenchView.vue|tsx`，读写统一走
  `frontend/src/api/local-service.ts`。
- 字段、状态、动作与流转目标集中在 `frontend/src/data/modules.ts`；示例数据在
  `frontend/src/data/seed.ts`。
- 状态流转由 `local-service.ts` 统一落盘，模块级字段校验和动作规则在
  `frontend/src/domain/<模块>.ts`，共享页面不写业务判断。
- 想回到初始数据：清掉浏览器里 `field-notebook:entries` 这一项，或调用 `resetModule(模块)`。

## 工作台使用

移动入口 /desk/index.html。使用 HTTPS 或 localhost 首次在线打开。草稿存于 localStorage，确认的日志存于 IndexedDB。支持定位、离线重开及 JSON 导出，数据按设备及站点保留。

### 移动工作台（public/desk）

- 每份草稿有稳定 `id`（localStorage 键 `field-notebook-draft`），每笔定位有独立请求令牌与纪元；定位结果只写回「发起时所属且仍是当前」的草稿。上一笔草稿保存后，其在途定位迟到不会写入下一稿，定位按钮也不会被旧请求锁住。
- 「撤销定位」会清除坐标并推进纪元，之后迟到的定位结果不再补坐标；无坐标时可直接手工填写点位名称保存。
- 保存先落草稿再写 IndexedDB（库 `field-notebook-v1` / store `observations`，与升级前一致）；写入失败不清空表单、不切换草稿，可直接重试。退出/重开后草稿续写，在途定位瞬态不恢复、不占用重新定位入口。
- 「导出日志」只读取已确认的本机观察（显式 `status:'草稿'` 或 `confirmed:false` 的记录排除），输出 `field-notebook.json`，保持 `id/site/note/point/created` 字段与 `created` 倒序。

### 日志复核 → 定位记录回执流程（/review、/location 页内专用面板）

- `/review` 的「现场观察 · 日志复核」面板读取 IndexedDB 中的本机现场日志，按**原观察编号**建立复核案；未保存的草稿不会进入。
- 同一次采样的定位读数保留版本（如初测误差 32 米的 v1，可作粗查依据）；可登记设备补齐的精度更正（如 18 米的 v2）。提交复核生成回执（localStorage 键 `field-notebook:field-workflow-v1`），回执固定留下实际采用的读数、误差、采用版本与原观察编号，并同步一条 `review` 模块记录。
- 每个复核案可凭回执**纠正一次**应用错误的定位，严格按原观察编号归属，不串改北坡等其他已核对记录（同步更新 `location` 模块行）。
- `/location` 的「定位记录」面板凭回执核定：仅当采纳依据仍有效且误差 `<= 25` 米时可「精确位置确认」；采用 32 米依据的回执只能「大致位置核对」，需回原复核改用 18 米更正读数并重新提交后，才能精确确认。

