# muad-openclaw 记忆/会话导出器

只读导出旧 muad-openclaw 的用户记忆和会话数据，按 `Pod → Human User → Agent` 维度落盘。

本文件只是使用手册，**不是运行依赖**；实际运行只需要：

```text
export_memory.py
```

脚本不会写 Console 数据库，也不会写运行时 State PVC；不会导出 `session-store/`、`openclaw.json`、`media/`、`identity/`、`logs/` 和 LLM/平台凭证。

---

## 1. 前提

- Python **3.7+**（推荐 3.9+），只用标准库，不需要 `pip install`。脚本已去掉 `Path.unlink(missing_ok=...)`、`str.removeprefix` 等 3.8/3.9 专用 API。
- 启动时会打印 `script_version`。当前版本：`2026-11-13.2`。如果测试机上没有这行，说明是旧副本。
- 脚本目前放在 `tools/memory-export/`，**尚未提交到 muad-openclaw 的 main**；`git pull` 不会更新它，需要单独拷贝 `export_memory.py`。
- `kubectl` 能访问目标集群（K8s 方式），或 `docker` 能访问运行时卷（Docker 方式）。
- 能读取 Console 的 SQLite 数据库文件。
- K8s `k8s` 方式需要权限：
  - `get/list pods,pvc`
  - `create/delete pods`
  - `exec` 进入临时 reader Pod
- K8s `k8s-exec` 方式只需要：
  - `get/list pods`
  - `exec` 进入已经运行的 `muad-oc-<pod_id>-*` Pod

先确认 Python 是否带 `sqlite3` 模块：

```bash
python3 --version
python3 -c "import sqlite3; print(sqlite3.sqlite_version)"
```

> master 宿主机没有 `sqlite3` 命令行工具没关系；脚本用的是 Python 标准库的 `sqlite3` 模块，不是命令行工具。

---

## 2. 选择运行位置

| 位置 | 是否推荐 | 说明 |
|---|---|---|
| **master / 运维机（`k8s`）** | 一般推荐 | 有 `kubectl`，把 Console DB 拷出来即可。脚本会创建临时 reader Pod 只读挂载 State PVC。 |
| **master / 运维机（`k8s-exec`）** | **LVM CSI 不能二次挂载时推荐** | 不创建 reader Pod，直接 `kubectl exec` 进运行中的 `muad-oc-<pod_id>-*`，从容器内读 State。 |
| **K8s Job** | 无创建 Pod 权限时推荐 | 把 Console DB 和 State PVC 挂进 Job，用 `--driver local --state-dir /state`。 |
| **Console Pod 里面** | 不推荐 | Console 是 Go 控制面镜像，默认没有 Python / `kubectl`，也不应给它创建 reader Pod 的权限。 |
| **Docker 主机** | Docker 部署时使用 | 使用 `--driver docker`，脚本通过 `docker run --rm -v <state-volume>:/state:ro` 读取。 |

---

## 3. 准备 Console 数据库

Console DB 在 console pod 里，路径通常是：

```text
/var/lib/muad-console/console.db
```

### 3.1 在 console pod 内做在线备份

优先使用 SQLite 的 `.backup`，避免 WAL 模式下直接拷主文件漏数据：

```bash
kubectl -n muad exec <console-pod> -- \
  sqlite3 /var/lib/muad-console/console.db ".backup /tmp/console.db"
```

例如：

```bash
kubectl -n muad exec muad-console-7c4b697ccb-prnrs -- \
  sqlite3 /var/lib/muad-console/console.db ".backup /tmp/console.db"
```

### 3.2 拷到 master / 运维机

```bash
mkdir -p /root/muad-export
chmod 700 /root/muad-export

kubectl -n muad cp \
  <console-pod>:/tmp/console.db \
  /root/muad-export/console.db

chmod 600 /root/muad-export/console.db
```

如果 `kubectl cp` 报 `tar: not found`，用 `cat`：

```bash
kubectl -n muad exec <console-pod> -- \
  cat /tmp/console.db > /root/muad-export/console.db
```

### 3.3 验证 DB

```bash
python3 - <<'PY'
import sqlite3
con = sqlite3.connect('/root/muad-export/console.db')
for row in con.execute("select pod_id, display_name, state from pods order by pod_id"):
    print(row)
PY
```

> Console DB 里有明文 LLM API Key。只放在受限目录，`chmod 600`，不要提交仓库，导出完成后按需删除。

---

## 4. 确认 Pod 和 PVC

```bash
kubectl -n muad get pods -o wide
kubectl -n muad get pvc
```

脚本默认 PVC 名是：

```text
muad-oc-<pod_id>-state
```

例如：

```text
pod01   → muad-oc-pod01-state
claw01  → muad-oc-claw01-state
claw12  → muad-oc-claw12-state
```

### `--pod` 怎么写

`--pod` 接受三种写法：

```bash
--pod pod01
--pod muad-oc-pod01
--pod muad-oc-pod01-78757f77c7-pv2cn
```

三种都会解析成逻辑 `pod_id=pod01`。

- `pod01`、`claw01` 不是缩写，是 Console DB 里的 `pods.pod_id`。
- `pod0`、`claw` 这种前缀缩写不支持。
- 多个 Pod 可以重复传 `--pod`，或者用 `--all-pods`。
- 如果 `kubectl get pods` 里有 `muad-oc-claw*`，但 Console DB 的 `pods` 表没有这些行，用 `--all-runtime-pods`：脚本按 `kubectl get pods` 的 `muad-pod` label 扫描，不依赖 DB。

---

## 5. 先 dry-run

dry-run 只打印 Pod、PVC、agent 路径，不创建 reader Pod，也不拷贝数据。

```bash
python3 /root/muad-export/export_memory.py \
  --console-db /root/muad-export/console.db \
  --driver k8s \
  --namespace muad \
  --pod pod01 \
  --dry-run \
  --out /root/muad-export/out
```

先看一个 Pod：

```bash
python3 /root/muad-export/export_memory.py \
  --console-db /root/muad-export/console.db \
  --driver k8s --namespace muad \
  --pod claw01 --dry-run --out /root/muad-export/out
```

再检查全部 Pod：

```bash
python3 /root/muad-export/export_memory.py \
  --console-db /root/muad-export/console.db \
  --driver k8s --namespace muad \
  --all-pods --dry-run --out /root/muad-export/out
```

> 当前 kubeconfig 的 context 就是目标集群时，不需要 `--context`；否则加 `--context <name>`。

---

## 6. 正式导出

### 6.1 先导一个 Pod

```bash
python3 /root/muad-export/export_memory.py \
  --console-db /root/muad-export/console.db \
  --driver k8s \
  --namespace muad \
  --pod pod01 \
  --out /root/muad-export/out
```

脚本会：

1. 在 `muad` namespace 创建临时 reader Pod；
2. 只读挂载 `muad-oc-pod01-state`；
3. 通过 `tar` 流式拉取 allowlist 文件；
4. 删除 reader Pod；
5. 写入 `raw/` 和 `derived/*.jsonl`。

检查：

```bash
cat /root/muad-export/out/<export_id>/pods/pod01/manifest.json
```

重点看 `memory_documents`、`sessions`、`queries` 的数量，以及 `queries.jsonl` 里的 `session_key`、`is_test_peer`、`available_memory_count`。

### 6.2 再导其余 Pod

```bash
python3 /root/muad-export/export_memory.py \
  --console-db /root/muad-export/console.db \
  --driver k8s --namespace muad \
  --pod claw01 \
  --out /root/muad-export/out
```

### 6.3 全量

如果 Console DB 的 `pods` 表包含全部 Pod：

```bash
python3 /root/muad-export/export_memory.py \
  --console-db /root/muad-export/console.db \
  --driver k8s-exec --namespace muad \
  --all-pods \
  --out /root/muad-export/out
```

如果 `kubectl get pods` 里有 `muad-oc-claw*`，但 Console DB 的 `pods` 表没有这些行，用运行时发现：

```bash
python3 /root/muad-export/export_memory.py \
  --console-db /root/muad-export/console.db \
  --driver k8s-exec --namespace muad \
  --all-runtime-pods \
  --out /root/muad-export/out
```

`--all-runtime-pods` 按 `kubectl get pods` 的 `muad-pod` label 扫描，不依赖 Console DB 的 `pods` 表。

生产环境 Pod 多、数据量大，建议先导一个 Pod，确认体积和内容后再全量。

---

## 7. 常见问题

### 7.1 State PVC 是 RWO，reader Pod 挂不上

State PVC 通常是 `ReadWriteOnce`。脚本会自动查找 `muad-oc-<pod_id>-*` 运行所在节点，并把 reader Pod 固定到该节点。

如果自动识别失败，手动指定：

```bash
--node-name <node-name>
```

例如：

```bash
--pod pod01 --node-name xos-8502d78f
```

### 7.1.1 LVM CSI 报 `already mounted`：改用 `k8s-exec`

如果 reader Pod 一直 `ContainerCreating`，`kubectl describe` 里出现：

```text
mount: /dev/mapper/... already mounted on /var/lib/kubelet/pods/...
```

说明这个 State PVC 是 **不能二次挂载的 RWO ext4/LVM CSI 卷**。即使 reader Pod 和运行 Pod 在同一节点，CSI 也拒绝第二次 mount。

这时不要创建 reader Pod，直接通过**已经在运行的运行时 Pod** 读取：

```bash
python3 /root/muad-export/export_memory.py \
  --console-db /root/muad-export/console.db \
  --driver k8s-exec \
  --namespace muad \
  --pod pod01 \
  --out /root/muad-export/out
```

`k8s-exec` 会：

- 找到 `muad-oc-pod01-*` 运行 Pod；
- `kubectl exec` 进去；
- 从容器里的 `/home/node/.openclaw` 用 `tar` 流式读取 allowlist 文件；
- 不创建 reader Pod，不删除/重启运行时 Pod。

默认参数：

```text
--remote-state-dir /home/node/.openclaw
--container <自动探测>
```

如果运行时容器的 State 挂载点不是 `/home/node/.openclaw`，用 `--remote-state-dir` 指定；如果容器名有多个，用 `--container` 指定。

需要权限：

- `kubectl exec` 进入 `muad-oc-<pod_id>-*`；
- 运行时镜像里有 `sh` 和 `tar`。

另外，之前卡住的 reader Pod 可以手动删掉：

```bash
kubectl -n muad delete pod muad-memory-export-pod01-6de89c9e --ignore-not-found
```

### 7.2 reader Pod 拉不到 busybox

内网可能没有 `busybox:latest`。换一个节点上已有、且带 `sh` 和 `tar` 的镜像：

```bash
--reader-image <内网已有镜像>
```

例如 `alpine:3.20` 或 OpenClaw worker 镜像。

### 7.3 没有创建 Pod 的权限

改用 K8s Job：

- 挂载 Console DB 到 `/data/console.db`
- 挂载目标 State PVC 到 `/state`
- 在 Job 里运行：

```bash
python3 /tools/memory-export/export_memory.py \
  --console-db /data/console.db \
  --driver local \
  --state-dir /state \
  --pod pod01 \
  --out /export
```

`local` 方式不需要 `kubectl`，也不需要创建 reader Pod。

### 7.4 master 没有 sqlite3 命令

不需要。脚本用 Python 标准库的 `sqlite3` 模块。

只需要确认：

```bash
python3 -c "import sqlite3"
```

如果连这个模块也没有，安装发行版对应的 Python sqlite 模块，或用 Python 容器/Job 跑 exporter。**不要**从 console pod 拷 `sqlite3` 二进制到宿主机。

### 7.5 Console DB 是 WAL 模式

不要直接拷 `console.db` 主文件。用 console pod 里的 `sqlite3 .backup`；如果只能 `cat`，把 `console.db-wal`、`console.db-shm` 一起拷到同目录。

### 7.6 `--all-pods` 某个 Pod 失败，后面 Pod 还要继续

默认行为是**继续导出其他 Pod**，把失败写进根目录 `manifest.json` 的 `failures`：

```json
{
  "failures": [
    {"pod_id": "pod02", "error": "no allowlisted state paths found ..."}
  ]
}
```

如果需要第一个失败就停，加：

```bash
--fail-fast
```

### 7.7 Console DB 里的 agent_id 和实际 workspace 不一致

例如 DB 里用户 `agent_id=attestations`，但 State 里没有 `workspace-attestations/`，只有别的 `workspace-*`。

脚本会同时读取：

- Console DB 的 `human_users.agent_id`
- State 目录里实际存在的 `workspace-*` 和 `agents/*`

两边取并集，再逐个检查路径。支持两种 workspace 布局：

```text
workspace-<agent>/memory
workspace-<agent>/USER.md
agents/<agent>/agent/memory
agents/<agent>/agent/USER.md
```

单用户 Pod 如果只有 `workspace/memory`，会自动回退到 main workspace。

如果某个 Pod 确实没有任何 allowlist 数据，会记录为 failure 并继续下一个 Pod；空 Pod 的 failure 可以忽略。

### 7.8 `--pod` 报 unknown pod id

说明 Console DB 的 `pods` 表里没有这个 `pod_id`。先查：

```bash
python3 - <<'PY'
import sqlite3
con = sqlite3.connect('/root/muad-export/console.db')
for row in con.execute("select pod_id, display_name, state from pods order by pod_id"):
    print(row)
PY
```

如果 DB 比较旧，先从 console pod 重新备份。

### 7.9 Console DB schema 和脚本不一致

脚本只 SELECT 白名单列（`pods`、`human_users`、`user_identities`、`llm_model_configs`、`skill_execution_records`、`long_task_tasks`）。如果内网版本 schema 不同，把以下输出发出来再调整：

```bash
kubectl -n muad exec <console-pod> -- \
  sqlite3 /var/lib/muad-console/console.db ".schema pods"
```

---

## 8. 输出结构

```text
<out>/<export_id>/
  manifest.json
  console.json
  pods/<pod_id>/
    pod.json
    users.json
    identities.json
    manifest.json
    raw/
      workspace-<agent>/memory/*.md
      workspace-<agent>/USER.md
      workspace-<agent>/IDENTITY.md
      ...
      agents/<agent>/sessions/sessions.json
      agents/<agent>/sessions/*.jsonl
      agents/<agent>/sessions/*.jsonl.reset.*
    derived/
      memory_documents.jsonl
      sessions_index.jsonl
      messages.jsonl
      queries.jsonl
```

- `memory_documents.jsonl`：每个 `workspace-<agent>/memory/*.md` 一行，包含创建时间、Session Key/ID、来源、摘要、原始内容和 user 轮次。
- `sessions_index.jsonl`：`sessions.json` 的每个 session key 一行，包含 channel、peer、模型、token、状态和时间。
- `messages.jsonl`：每个 message 事件一行；tool result 文本会被 `--max-text-chars` 截断；trajectory JSONL 默认不导出。
- `queries.jsonl`：每个非 blocked 的 user 消息一行，包含前文 `context` 和该时刻可用的 `available_memory_ids`。

---

## 9. 时间规则

查询发生在时间 T 时，只有 `created_at < T` 的记忆文档可用。

同一 session 的摘要一定排除，因为 OpenClaw 是在会话结束后才生成它；把它当作该 session 内问题的记忆会造成未来泄漏。

---

## 10. 安全

- 原始文件包含真实用户数据，导出目录设为 `0700`；不要提交仓库。
- `console.json` 默认隐藏 display name 和 external ID；原始 session key 仍含 peer ID，`raw/` 不要外传。
- 脚本不会导出：
  - `agents/<agent>/session-store/`（平台凭证）
  - `openclaw.json` / 备份（LLM、通道密钥）
  - `media/`、`identity/`、`logs/`
  - `state/openclaw.sqlite*`（可能含密钥）
- Console DB 含明文 LLM API Key；`chmod 600`，用完按需删除。

---

## 11. 已知限制

- 旧项目的记忆是 **session 摘要 Markdown**，不是原子事实。适合文档级检索和时序测试；映射到当前 `MemoryRecord` 事实模型需要额外转换。
- `USER.md` / `IDENTITY.md` 是持久资料，和 `memory/*.md` 分开导出，不要混为一类。
- 如果记忆文件被改写，PVC 只有最终内容；精确历史快照需要定期备份或版本化 State 导出。
- 导出器不生成相关性标签。`queries.jsonl` 只提供候选快照；`required / acceptable / negative` 仍需人工标注。
- `queries.jsonl` 里可能混有 e2e/smoke 会话；用 `is_test_peer`、`session_key`、`peer` 过滤，生产数据建议先只保留真实 peer。

---

## 12. 规范化成数据集

导出后运行同目录的 `normalize_pod_export.py`，把 export 目录转成可标注、可复跑的数据集。

### 输入

```text
<export_dir>/
  console.json
  manifest.json
  pods/<pod_id>/
    pod.json
    users.json
    identities.json
    derived/
      memory_documents.jsonl
      sessions_index.jsonl
      messages.jsonl
      queries.jsonl
```

不需要数据库、集群或模型。

### 命令

```bash
python3 normalize_pod_export.py \
  --export-dir /root/muad-export/out/20261113T052016Z \
  --out /root/muad-export/dataset-pod01-v1
```

可选参数：

```text
--pod pod01          # 只处理一个 Pod
--chunk-chars 1200   # 记忆 section 切块上限
--max-candidates 8   # label sheet 每 query 最多带几个候选 doc
--limit-queries 50   # 冒烟测试
```

### 输出

```text
dataset/
  queries.jsonl          # 去重、补 user/agent、query_type_hint、context
  memory_docs.jsonl      # doc 级：session_summary / daily_note
  memory_chunks.jsonl    # section/chunk 级：doc_id、section_path、text
  candidates.jsonl       # 每 query 的候选 doc + top chunks
  duplicates.jsonl       # 被去重的 (session,text)
  sessions_index.jsonl   # 原 export 的当前 session 索引
  label_sheet.csv        # 给标注人：query + 候选 doc + 空标签列
  audit.json             # 每 Pod/用户/类型/层级/预算统计
  manifest.json          # 输入 hash、参数、输出计数
```

`query_type_hint`、`layer_hints` 都是启发式提示，不是最终标签；`label_sheet.csv` 的 `required_doc_ids / acceptable_doc_ids / negative_doc_ids` 需要人工填写。

### 注意

- 同一 session 的 memory 摘要是会话结束后生成的，**不能当作该 session 内查询的正例**；`available_memory_ids` 已经排除了同 session。
- 6 篇 daily note 没有 session_id，是长期过程/历史记忆，不是 session 摘要。
- 46KB 长文档会被切成多个 chunk；`audit.json` 会报告 `docs_over_2048_chars` / `chunks_over_1024_chars`，用于预算评估。
- `label_sheet.csv` 和 `queries.jsonl` 含真实查询文本；只在受限目录使用，不要提交仓库。

