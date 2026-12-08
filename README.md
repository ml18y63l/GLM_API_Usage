# GLM 用量面板

查询智谱 GLM Coding Plan **团队版**（Team Plan）API Key 的额度使用情况：**5 小时窗口**与**每周窗口**的已用百分比、重置倒计时、套餐档位。纯本地运行，零第三方依赖。

## 快速开始

1. 安装 Python 3.8+（Windows 用官方安装器或 Anaconda 均可）。
2. 启动：

   - Windows：双击桌面上的 **GLM 用量面板** 快捷方式（首次创建见下方「桌面图标」），或进入本目录双击 `start.bat` / 命令行运行 `py app.py`
   - macOS / Linux：`python3 app.py`

3. 浏览器会自动打开 <http://127.0.0.1:8787>（若端口被占用会自动顺延至 8796，以启动窗口显示的地址为准）。

启动后按 `Ctrl+C`（或直接关闭窗口）退出。

## 桌面图标

桌面上的 **GLM 用量面板** 快捷方式指向 `start.bat`，图标取自 `app.ico`（深色磁贴 + 量规设计，沿用应用界面配色）。快捷方式丢失时重建：右键 `start.bat` →「发送到 → 桌面快捷方式」，再右键快捷方式 →「属性 → 更改图标」，选择 `app.ico`。

`app.ico` 内含 16–256 八档尺寸，由 `py make_icon.py` 生成（可改配色后重新生成；需 Pillow）。浏览器标签页图标也来自同一个文件（服务器在 `/favicon.ico` 提供）。

## 配置凭据（三项缺一不可）

在页面顶部的「凭据配置」里填写：

| 凭据 | 说明 |
| --- | --- |
| API Key | 团队 API Key（向团队管理员索取） |
| 组织 ID | 形如 `org-xxxxxxxx` |
| 项目 ID | 形如 `proj-xxxxxxxx` |

组织 ID 和项目 ID 出现在团队管理后台「用量统计」页（`bigmodel.cn/coding-plan/team/usage-stats`）的**网址**里——只有管理员能登录该后台，请向管理员索取这两个 ID。

凭据只保存在**本浏览器的 localStorage** 中；查询请求由本机服务（只监听 `127.0.0.1`）直连智谱官方接口，不经过任何第三方服务器。

## 界面说明

- **5 小时窗口 / 每周窗口**：大数字为已用百分比，量程条颜色随余量变化（正常 → 接近限额 → 即将耗尽，并配文字标签），下方为重置倒计时。
- **数据明细**：展开可查看接口原始 JSON 返回——该接口未见于智谱公开文档，若官方调整字段，可在这里排查。
- **自动刷新**：底部开关控制开关，右侧下拉选择间隔档位 —— **60 秒（默认）/ 5 分钟 / 10 分钟 / 30 分钟**，档位持久保存；查询失败时保留上次成功数据并淡化显示。切换档位后按新间隔重新计时，想立即更新点「刷新」。
- **深浅主题**：跟随系统，右上角可手动切换。
- **预览模式**：浏览器访问 `http://127.0.0.1:8787/?demo=1` 可用示例数据查看界面效果；`&theme=dark` 强制深色；`&interval=300000`（毫秒，可选 60000/300000/600000/1800000）预览各刷新档位。

## 错误对照

| 现象 | 含义与处理 |
| --- | --- |
| 鉴权失败（HTTP 401/403） | API Key 无效，或组织 ID / 项目 ID 不正确 |
| 该 API Key 未开通 Coding Plan 套餐 | Key 本身有效，但账号没有团队套餐订阅 |
| 接口业务错误 | 智谱返回了错误信息，具体原因见提示文案 |
| 无法连接智谱服务（502） | 本机到 `open.bigmodel.cn` 的网络不通或超时 |

## 实现备注

- 查询端点为 `GET https://open.bigmodel.cn/api/monitor/usage/quota/limit?type=2`，需同时携带 `Authorization`（API Key）、`bigmodel-organization`、`bigmodel-project` 三个请求头。依据 [sub2api issue #6266](https://github.com/Wei-Shaw/sub2api/issues/6266) 及 cc-switch 的实现整理。
- `Authorization` 头以**不加 Bearer 前缀**为准；若上游返回 401，服务端会自动用 `Bearer <key>` 再试一次（响应头 `X-Auth-Variant` 标明实际生效的写法）。
- 响应中 `data.limits[]` 里只有 `type: TOKENS_LIMIT` 的条目是额度：`unit: 3` 为 5 小时窗口、`unit: 6` 为周窗口；解析逻辑与 [cc-switch](https://github.com/farion1231/cc-switch) 的 `parse_zhipu_token_tiers` 对齐（含 `unit` 缺失时按重置时间的兜底启发式）。
- 该接口属内部监控接口，**智谱未承诺稳定性**；若某天查询失败而凭据确认无误，请展开「数据明细」对比响应形态是否变化。

## 文件结构

```
API_Usage/
├── app.py          # 本地服务：静态页面 + 额度查询代理（仅标准库）
├── index.html      # 页面结构
├── style.css       # 样式（浅色/深色双主题）
├── app.js          # 查询、解析与渲染逻辑
├── parser_tests.js # 回归测试：解析逻辑 + 刷新档位行为（node parser_tests.js）
├── app.ico         # 应用图标（16–256 八档，桌面快捷方式与浏览器页签共用）
├── make_icon.py    # 图标生成脚本（py make_icon.py 重新生成，需 Pillow）
├── start.bat       # Windows 一键启动
└── README.md
```
