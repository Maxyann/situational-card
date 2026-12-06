"""Local model configuration and the version 1 subtitle-adapter protocol."""
from dataclasses import dataclass
import json
import os
from pathlib import Path
import shutil

DEFAULT_MODEL = "gpt-6.2-sol"
GROK_MODEL = "grok-4.7"


class ProviderError(Exception):
    pass


@dataclass(frozen=True)
class Provider:
    model: str = DEFAULT_MODEL
    executable: str = ""  # Empty selects the bundled Codex integration.


def load_provider(path, *, optional=False):
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        if optional:
            return Provider()
        raise ProviderError("找不到模型配置文件。")
    except (OSError, ValueError, RecursionError) as error:
        raise ProviderError("无法读取模型配置文件。") from error
    if not isinstance(data, dict) or data.get("kind") not in ("codex", "stdio"):
        raise ProviderError("模型配置的 kind 必须是 codex 或 stdio。")
    stdio = data["kind"] == "stdio"
    if data.keys() - ({"kind", "model", "executable"} if stdio else {"kind", "model"}):
        raise ProviderError("模型配置含有未知字段。")
    model = data.get("model", "" if stdio else DEFAULT_MODEL)
    if not isinstance(model, str) or not model.strip() or len(model) > 160 or not model.isprintable():
        raise ProviderError("请在模型配置中填写有效的 model 名称。")
    executable = data.get("executable", "")
    if stdio and (not isinstance(executable, str) or not Path(executable).is_absolute()
                  or "\x00" in executable or not Path(executable).is_file() or not os.access(executable, os.X_OK)):
        raise ProviderError("executable 必须是本机可执行适配器的绝对路径。")
    return Provider(model, executable)


def task_files(prompts, translate, track, mode):
    if track:
        from batch_review import TRACK_REASONING_EFFORT
        extract = mode == "extract"
        return ("extract" if extract else "review", prompts / "track-review.txt",
                prompts / ("track-extract-schema.json" if extract else "track-schema.json"), TRACK_REASONING_EFFORT)
    if translate:
        return "translate", prompts / "translator.txt", prompts / "translation-schema.json", "low"
    return "explain", prompts / "tutor.txt", prompts / "lesson-schema.json", "medium"


def invocation(provider, work, prompts, payload, translate, track):
    task, instructions, schema, effort = task_files(prompts, translate, track, payload.get("mode"))
    if provider.executable:
        packet = {
            "version": 1,
            "task": task,
            "model": provider.model,
            "reasoningEffort": effort,
            "instructions": instructions.read_text(encoding="utf-8"),
            "schema": json.loads(schema.read_text(encoding="utf-8")),
            "input": payload,
        }
        return [provider.executable], packet
    return codex_args(work, provider.model, instructions, schema, effort), payload


def codex_binary():
    candidates = (
        "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
        "/Applications/Codex.app/Contents/Resources/codex",
        "/opt/homebrew/bin/codex", "/usr/local/bin/codex", shutil.which("codex"),
    )
    for candidate in candidates:
        if candidate and os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    raise ProviderError("本机没有找到 Codex CLI。请先安装并登录 Codex，再重试。")


def codex_args(work, model, instructions, schema, effort):
    args = [codex_binary(), "--no-daemon", "exec", "--ephemeral", "--ignore-user-config",
            "--model", model, "--ignore-rules", "--skip-git-repo-check",
            "--strict-config", "--color", "never",
            "-C", str(work), "--output-schema", str(schema),
            "--output-last-message", str(work / "result.json")]
    # These switches are verified with the bundled CLI. Unsupported options fail closed.
    for feature in ("shell_tool", "unified_exec", "apps", "plugins", "computer_use",
                    "browser_use", "view_image", "image_generation", "workspace_dependencies",
                    "code_mode_host", "skill_search", "goals"):
        args.extend(["--disable", feature])
    for config in (
        'approval_policy="never"', 'default_permissions="lesson"',
        'permissions.lesson.filesystem={":workspace_roots"="read"}',
        'permissions.lesson.network.enabled=false', 'web_search="disabled"',
        'agents.enabled=false', 'apps._default.enabled=false', 'tools.update_plan.enabled=false',
        'memories.use_memories=false', 'memories.generate_memories=false',
        'skills.include_instructions=false', 'skills.bundled.enabled=false',
        'history.persistence="none"', 'project_doc_max_bytes=0', 'shell_environment_policy.inherit="none"',
        'include_apps_instructions=false', 'include_environment_context=false',
        'include_collaboration_mode_instructions=false', 'model_reasoning_effort=' + json.dumps(effort),
        'model_instructions_file=' + json.dumps(str(instructions)),
    ):
        args.extend(["-c", config])
    return args + ["-"]
