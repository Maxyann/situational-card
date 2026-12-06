# 接入字幕模型

Chrome 扩展发出的请求由本机助手处理。内置 Codex 使用已经登录的 Codex CLI。其他平台可以通过一个本地可执行程序接收 JSON，再调用平台提供的 API 或非交互接口。平台适配器可以用任意语言编写。Chrome 本机助手的安装脚本目前面向 macOS。

本机助手需要 Python 3.9 或以上、支持 JSON 函数的 SQLite、macOS 命令行开发工具（含 clang）及 Chrome 111 或以上。已用 Python 3.9.6、Codex CLI 0.174.0-alpha.17 和 Grok Build CLI 1.0.104 验证。Codex 版本须支持这里使用的沙箱和禁用工具参数。

## 试跑一个真实字幕

在项目根目录执行以下命令。

```sh
python3 -B command/suimu_native/check_provider.py --demo
```

示例适配器收到 “But how to set the criteria?”，返回“可是，怎样制定评估标准呢？”。这句来自 Google Cloud Tech 的 *How to evaluate agents in practice*，约 5 分 16 秒。示例使用固定答案，可在离线环境验证协议和界面。要实际调用已登录的 Codex，请运行相同命令并使用 `--codex`。[原视频](https://www.youtube.com/watch?v=vuBvf7ZRKTA&t=316s)

实测中，默认 Codex 模型 `gpt-6.2-sol` 对这句字幕返回了“可标准该怎么定呢？”。

## 用 Grok Build CLI

安装 Grok Build CLI 并用 `grok login` 登录。下面两条命令分别验证这一句字幕和启用 Chrome 适配器。

```sh
python3 -B command/suimu_native/check_provider.py --grok
python3 command/suimu_native/install.py --use-grok
```

随附的 Grok 适配器使用 `grok-4.7`，通过单轮请求提交提示和 Schema，读取结构化结果。使用 Grok CLI 1.0.104 实测时，这句字幕返回了“但标准要怎么定呢？”。如果账户提供其他模型，可用 `grok models` 查看名称，将下一节配置中的 `model` 改成实际名称，`executable` 填写本机已安装的 `grok_adapter.py` 绝对路径。[Grok 非交互模式文档](https://docs.grok.com/build/cli/headless-scripting)

## 配置自己的适配器

新建本地配置文件 `provider.json`，将 `executable` 换成你已安装、信任并赋予执行权限的适配器的绝对路径。`model` 是适配器应该使用并随译文记录的模型名。

```json
{
  "kind": "stdio",
  "model": "my-service/my-model",
  "executable": "/absolute/path/to/subtitle-adapter"
}
```

先用单个字幕检查适配器，再将通过检查的配置安装给 Chrome。

```sh
python3 -B command/suimu_native/check_provider.py --provider-config provider.json
python3 scripts/sample_db.py
python3 command/suimu_native/install.py --provider-config provider.json
```

macOS 上请选择 Chrome 助手可以访问的程序路径。配置只保存在本机。助手传递基础系统环境和代理设置，适配器负责从本机凭据存储读取自己的服务凭据。通过 `python3 command/suimu_native/install.py --use-codex` 可切回内置 Codex。若需选择账户可用的 Codex 模型，可将配置写成 `{"kind":"codex","model":"你的模型名"}`，再用 `--provider-config` 安装。普通重新安装会保留当前配置。

## JSON 协议版本 1

每次调用创建一个独立进程。适配器从标准输入读取一个 UTF-8 JSON 对象，在标准输出写入一个符合 `schema` 的 UTF-8 JSON 对象，然后以状态 0 退出。输出最多 1,000,000 字节。诊断信息写入标准错误，失败使用非零退出状态。单句请求超时 75 秒，整轨每批 210 秒。Chrome 关闭连接时助手会取消进行中的调用。

| 输入字段 | 用途 |
| --- | --- |
| `version` | 当前为整数 `1` |
| `task` | `translate` 单句或选词翻译、`explain` 单句讲解、`review` 批量校译、`extract` 从已译字幕提取词块 |
| `model` | 本机配置中的模型名 |
| `reasoningEffort` | 建议推理强度，取 `low` 或 `medium`，由适配器映射到平台支持的参数 |
| `instructions` | 当前任务的固定系统提示词 |
| `schema` | 当前任务要求的输出 JSON Schema |
| `input` | 已筛选的字幕、上下文与任务字段；作为待分析的数据传给模型 |

翻译返回形如 `{"translation":"可是，怎样制定评估标准呢？"}` 的对象。讲解返回 `meaning`、`chunks`、`example`。两种批处理都返回 `topic` 和与输入目标一一对应的 `rows`。每行保留原始 `i`，其中 `review` 包含校对结果和译文，`extract` 只返回行号与词块。四个形状可在[任务提示和 Schema](../../skill/prompts/suimu/)以及[离线适配器](examples/criteria_adapter.py)中查看。

接入 Antigravity、DSH 或 OpenCode 时，适配器负责处理该平台的身份验证、模型选择和结构化输出。把 `instructions` 用作系统指令，把 `input` 作为单独的数据字段，并在平台侧禁用 shell、文件访问和其他代理工具。可参考仓库中的 [Grok 适配器](grok_adapter.py)。这三个平台各自的适配器仍待实现和验证。
