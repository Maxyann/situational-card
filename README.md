# Situational Card · 随幕情景卡

把视频里的一句话做成可重听、可拆解的英语学习卡。点画面播放这句原声，点字幕中的词或表达查看它在这一刻的意思。卡片下半部默认模糊，点击可揭示译文和拆解，切换场景会重新遮住。

公开版收录 Google Cloud Tech 的 **How to evaluate agents in practice**。13 张卡均附该句的本地原声和画面。浏览和练习使用 Python 3.9 或更新版本、自带 JSON 函数的 SQLite 和浏览器。第一次启动时，程序从仓库中的文本种子生成 SQLite 词库。新收藏、笔记和练习记录保存在自己的电脑上。[示例数据与出处](data/sample/README.md)

## 打开第一张卡

首次使用时克隆仓库并启动。macOS 下载并解压项目后，也可以双击 [打开情景卡.command](command/打开情景卡.command)。

```sh
git clone https://github.com/Maxyann/situational-card.git
cd situational-card
python3 -B command/app.py --open
```

打开视频目录里的 **How to evaluate agents in practice**。在 5:16 的卡片上点画面听原句，点下半部查看讲解，再点高亮的词进入词卡。左右方向键切换场景，时间链接可跳转到 YouTube 对照原片。默认端口是 8796，可通过 `--port` 修改。[本机试用卡 · 5:16](http://127.0.0.1:8796/?scene=0b08387e5f66)

## 从 YouTube 收藏

在桌面 Chrome 的扩展管理页开启「开发者模式」，选择「加载已解压的扩展程序」，打开本仓库的 `interfaces/browser/suimu`。macOS 用户可以安装本机助手，将 YouTube 上选中的词、当前字幕和时间位置保存到这个项目。编译安装助手需要 Xcode Command Line Tools。整轨校对由侧栏的「开始准备」按钮启动。[随幕使用说明](interfaces/browser/suimu/README.md)

```sh
python3 scripts/sample_db.py
python3 command/suimu_native/install.py
```

## 模型平台

| 平台 | 接入方式 |
| --- | --- |
| Codex | 默认后端，使用已登录的本机 Codex CLI。 |
| Grok | 使用已登录的 Grok Build CLI。执行 `python3 command/suimu_native/install.py --use-grok` 切换。 |
| Antigravity、DSH、OpenCode 及其他平台 | 可按通用适配器协议接入。这三个平台的专用适配器尚待实现。 |

Chrome 将字幕请求发给本机助手。适配器从标准输入读取任务、模型、提示词、输出结构和字幕，向标准输出返回 JSON。翻译、单句讲解、整轨校对和词块提取共用这一接口。随仓库提供的固定答案适配器可用下面的命令离线试跑。真实平台的配置和验证命令见[适配器开发说明](command/suimu_native/ADAPTERS.md)。

```sh
python3 -B command/suimu_native/check_provider.py --demo
```

## 验证

```sh
python3 -B -m unittest discover -s command/tests
node --test interfaces/browser/suimu/tests/*.test.cjs
```
