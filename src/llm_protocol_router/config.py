"""配置加载：.env + models.yaml。

设计原则：
- 敏感项（API key）必须从环境变量读，yaml 里不能写明文
- yaml 里非密钥字段允许 ${VAR} 占位，加载时展开
- 代码层只引"角色名"，角色 → provider+model 的映射全在 yaml
"""

from __future__ import annotations

import os
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import yaml

from .endpoints import TYPE_TO_PROTOCOL, normalize_type, resolve_endpoint, type_of
from .errors import ConfigError, MissingEnvVarError

DEFAULT_BASE_URL = {"openai": "https://api.openai.com/v1", "anthropic": "https://api.anthropic.com"}

_ENV_VAR_RE = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)\}")


def _expand_env(value: Any) -> Any:
    """递归把字符串里的 ${VAR} 替换为环境变量值。未设置则报错。"""
    if isinstance(value, str):

        def _sub(m: re.Match[str]) -> str:
            name = m.group(1)
            v = os.environ.get(name)
            if v is None:
                raise MissingEnvVarError(
                    f"环境变量 {name} 未设置（被配置文件引用） / "
                    f"Environment variable {name} is not set (referenced by config)"
                )
            return v

        expanded = _ENV_VAR_RE.sub(_sub, value)
        if "${" in expanded:
            raise ConfigError(
                f"配置中存在无法解析的占位符 {value!r}（格式错误的 ${{...}}） / "
                f"Unresolved or malformed placeholder in config: {value!r}"
            )
        return expanded
    if isinstance(value, list):
        return [_expand_env(x) for x in value]
    if isinstance(value, dict):
        return {k: _expand_env(v) for k, v in value.items()}
    return value


@dataclass
class ProviderSpec:
    """provider 的协议 + 端点 + 密钥。api_key 已是从 env 读出的实值。

    config_error：该 provider 的环境类配置缺口（缺 key / ${VAR} 未设置）。
    加载期只记录不抛——多 provider 配置下某列没配好不应连坐拖死其它角色；
    绑定到该 provider 的角色被实际使用（ChatClient 构造）时才抛出。
    """

    name: str
    protocol: str  # "openai" | "anthropic"
    base_url: str | None
    api_key: str
    extra_headers: dict
    config_error: str | None = None
    api: str = "chat_completions"  # openai: "responses" | "chat_completions"; anthropic: "messages"
    display_name: str = ""  # 显示名（yaml 的 name；缺省等于 id）
    models: list = field(
        default_factory=list
    )  # 该服务商可用模型 ID 清单（yaml 的 models，可选，仅供 UI / 校验参考）

    def __post_init__(self) -> None:
        if not self.display_name:
            self.display_name = self.name
        if self.protocol not in ("openai", "anthropic"):
            raise ConfigError(
                f"provider {self.name!r} 的 protocol={self.protocol!r} 不合法，"
                "只支持 'openai' | 'anthropic' / "
                f"provider {self.name!r} has invalid protocol={self.protocol!r}, "
                "only 'openai' | 'anthropic' are supported"
            )
        if self.api not in ("responses", "chat_completions", "messages"):
            raise ConfigError(
                f"provider {self.name!r} 的 api={self.api!r} 不合法，"
                "只支持 'responses' | 'chat_completions' | 'messages'"
            )
        if self.protocol == "anthropic" and self.api not in ("messages", "chat_completions"):
            raise ConfigError("Anthropic provider 只能使用 Messages API；请设置 api: messages")

    @property
    def api_type(self) -> str:
        """合成后的接口类型：chat_completions | responses | anthropic。"""
        return type_of(self.protocol, self.api)

    def endpoint(self, kind: str = "chat") -> str | None:
        """该 provider 最终请求地址（resolve_endpoint 的便捷封装）。

        base_url 未配置时按官方 SDK 缺省地址计算。
        """
        return resolve_endpoint(
            self.api_type, self.base_url or DEFAULT_BASE_URL.get(self.protocol), kind
        )


@dataclass
class RoleSpec:
    """角色绑定：哪个 provider + 哪个 model + 默认参数。"""

    name: str
    provider: ProviderSpec
    model: str
    params: dict  # max_tokens / temperature / top_p ...


@dataclass
class Config:
    roles: dict[str, RoleSpec]
    providers: dict[str, ProviderSpec]

    def role(self, name: str) -> RoleSpec:
        if name not in self.roles:
            raise ConfigError(
                f"角色 {name!r} 未在 models.yaml 的 roles 中定义 / "
                f"Role {name!r} is not defined in models.yaml roles; "
                f"已定义角色 / defined roles: {list(self.roles)}"
            )
        return self.roles[name]


def _load_dotenv_if_present(env_path: Path) -> None:
    """轻量解析 .env，不依赖 python-dotenv。已存在的 env 变量不覆盖。"""
    if not env_path.is_file():
        return
    for line in env_path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        k = k.strip()
        v = v.strip().strip('"').strip("'")
        if k and k not in os.environ:
            os.environ[k] = v


def _resolve_type(name: str, spec: dict) -> tuple[str, str]:
    """解析 (protocol, api)。

    新写法：`type: chat_completions | responses | anthropic` 一个字段。
    旧写法：`protocol` + `api` 两个字段（0.3.0 及以前），继续支持，结果与 0.3.0 完全一致。
    两种写法同时出现且互相矛盾 → ConfigError。
    """
    protocol = spec.get("protocol")
    api_raw = spec.get("api")
    type_raw = spec.get("type")
    if type_raw is not None and str(type_raw).strip() != "":
        t = normalize_type(type_raw)
        if t is None:
            raise ConfigError(
                f"provider {name!r} 的 type={type_raw!r} 不合法，"
                "只支持 'chat_completions' | 'responses' | 'anthropic' / "
                f"provider {name!r} has invalid type={type_raw!r}"
            )
        want_protocol, want_api = TYPE_TO_PROTOCOL[t]
        if protocol and str(protocol) != want_protocol:
            raise ConfigError(
                f"provider {name!r} 的 type={t!r} 与 protocol={protocol!r} 矛盾；只写 type 即可 / "
                f"provider {name!r}: type={t!r} conflicts with protocol={protocol!r}; "
                "use type alone"
            )
        if api_raw and str(api_raw).strip().lower() != want_api:
            raise ConfigError(
                f"provider {name!r} 的 type={t!r} 与 api={api_raw!r} 矛盾；只写 type 即可 / "
                f"provider {name!r}: type={t!r} conflicts with api={api_raw!r}; use type alone"
            )
        return want_protocol, want_api
    if not protocol:
        raise ConfigError(
            f"provider {name!r} 缺 protocol 字段（或使用新写法 type） / "
            f"provider {name!r} is missing the protocol field (or use the new `type` field)"
        )
    api = (
        str(api_raw or ("messages" if protocol == "anthropic" else "chat_completions"))
        .strip()
        .lower()
    )
    return protocol, api


def load_config(
    project_root: str | os.PathLike = ".",
    *,
    models_file: str = "models.yaml",
    env_file: str = ".env",
) -> Config:
    """加载配置。

    加载顺序：
    1. project_root/.env → os.environ（已存在的 env 不覆盖）
    2. project_root/models.yaml；其中 ${VAR} 展开自 env

    所有 provider 必须用 api_key_env 指向一个环境变量名，不允许在 yaml 中写明文密钥。

    校验语义：结构类错误（缺段 / 缺字段 / 协议名不合法）即时抛 ConfigError；
    环境类缺口（key 未设置 / base_url 的 ${VAR} 未设置）只记录在
    ProviderSpec.config_error，绑定该 provider 的角色被 ChatClient 实际使用时才抛
    ——保证多 provider 配置下「一列没配好」不连坐拖死其它角色。
    """
    root = Path(project_root).expanduser().resolve()
    _load_dotenv_if_present(root / env_file)

    cfg_path = root / models_file
    if not cfg_path.is_file():
        raise ConfigError(f"找不到配置文件 {cfg_path} / Config file not found: {cfg_path}")

    raw = yaml.safe_load(cfg_path.read_text(encoding="utf-8")) or {}
    providers_raw = raw.get("providers") or {}
    roles_raw = raw.get("roles") or {}
    if not providers_raw:
        raise ConfigError(
            f"{cfg_path} 缺 providers 段 / {cfg_path} is missing the providers section"
        )
    if not roles_raw:
        raise ConfigError(f"{cfg_path} 缺 roles 段 / {cfg_path} is missing the roles section")

    # 环境类缺口（缺 key / ${VAR} 未设置）按 provider 记录、不在加载期抛：
    # 多 provider 配置下，某一列没配好不应连坐拖死用其它 provider 的角色；
    # 结构类错误（缺 protocol / 缺 api_key_env / 协议名不合法）仍即时抛（yaml 写错必须修）。
    providers: dict[str, ProviderSpec] = {}
    for name, spec in providers_raw.items():
        protocol, api = _resolve_type(name, spec)
        display_name = str(spec.get("name") or name)
        models_raw = spec.get("models") or []
        if not isinstance(models_raw, list) or not all(isinstance(m, str) for m in models_raw):
            raise ConfigError(
                f"provider {name!r} 的 models 必须是字符串列表 / "
                f"provider {name!r}: models must be a list of strings"
            )

        config_error: str | None = None
        base_url = spec.get("base_url")
        if base_url is not None:
            try:
                base_url = _expand_env(base_url)
            except MissingEnvVarError as e:  # 结构类错误（占位符格式错）不在此吞，照旧即时抛
                config_error = str(e)
                base_url = None

        key_env = spec.get("api_key_env")
        if not key_env:
            raise ConfigError(
                f"provider {name!r} 缺 api_key_env（密钥必须从环境变量读取，不允许明文） / "
                f"provider {name!r} is missing api_key_env "
                "(the key must be read from an environment variable, not hard-coded)"
            )
        api_key = os.environ.get(key_env)
        if not api_key:
            config_error = config_error or (
                f"provider {name!r} 所需环境变量 {key_env} 未设置 / "
                f"provider {name!r} requires environment variable {key_env}, "
                "which is not set"
            )
            api_key = ""

        try:
            extra_headers = _expand_env(spec.get("extra_headers") or {})
        except MissingEnvVarError as e:
            config_error = config_error or str(e)
            extra_headers = {}
        extra_headers = {str(k): str(v) for k, v in extra_headers.items()}
        providers[name] = ProviderSpec(
            name=name,
            protocol=protocol,
            api=api,
            base_url=base_url,
            api_key=api_key,
            extra_headers=extra_headers,
            config_error=config_error,
            display_name=display_name,
            models=list(models_raw),
        )

    roles: dict[str, RoleSpec] = {}
    for name, spec in roles_raw.items():
        prov_name = spec.get("provider")
        if not prov_name:
            raise ConfigError(
                f"role {name!r} 缺 provider 字段 / role {name!r} is missing the provider field"
            )
        if prov_name not in providers:
            raise ConfigError(
                f"role {name!r} 引用未定义的 provider={prov_name!r} / "
                f"role {name!r} references undefined provider={prov_name!r}"
            )
        model = spec.get("model")
        if not model:
            raise ConfigError(
                f"role {name!r} 缺 model 字段 / role {name!r} is missing the model field"
            )
        params = {k: v for k, v in spec.items() if k not in ("provider", "model")}
        roles[name] = RoleSpec(
            name=name,
            provider=providers[prov_name],
            model=model,
            params=params,
        )

    return Config(roles=roles, providers=providers)
