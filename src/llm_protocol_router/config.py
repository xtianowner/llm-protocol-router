"""配置加载：.env + models.yaml。

设计原则：
- 敏感项（API key）必须从环境变量读，yaml 里不能写明文
- yaml 里非密钥字段允许 ${VAR} 占位，加载时展开
- 代码层只引"角色名"，角色 → provider+model 的映射全在 yaml
"""
from __future__ import annotations

import os
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import yaml

from .errors import ConfigError

_ENV_VAR_RE = re.compile(r"\$\{([A-Z_][A-Z0-9_]*)\}")


def _expand_env(value: Any) -> Any:
    """递归把字符串里的 ${VAR} 替换为环境变量值。未设置则报错。"""
    if isinstance(value, str):

        def _sub(m: re.Match[str]) -> str:
            name = m.group(1)
            v = os.environ.get(name)
            if v is None:
                raise ConfigError(f"环境变量 {name} 未设置（被配置文件引用）")
            return v

        return _ENV_VAR_RE.sub(_sub, value)
    if isinstance(value, list):
        return [_expand_env(x) for x in value]
    if isinstance(value, dict):
        return {k: _expand_env(v) for k, v in value.items()}
    return value


@dataclass
class ProviderSpec:
    """provider 的协议 + 端点 + 密钥。api_key 已是从 env 读出的实值。"""

    name: str
    protocol: str  # "openai" | "anthropic"
    base_url: str | None
    api_key: str
    extra_headers: dict

    def __post_init__(self) -> None:
        if self.protocol not in ("openai", "anthropic"):
            raise ConfigError(
                f"provider {self.name!r} 的 protocol={self.protocol!r} 不合法，"
                "只支持 'openai' | 'anthropic'"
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
                f"角色 {name!r} 未在 models.yaml 的 roles 中定义；"
                f"已定义角色：{list(self.roles)}"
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
    """
    root = Path(project_root).expanduser().resolve()
    _load_dotenv_if_present(root / env_file)

    cfg_path = root / models_file
    if not cfg_path.is_file():
        raise ConfigError(f"找不到配置文件 {cfg_path}")

    raw = yaml.safe_load(cfg_path.read_text(encoding="utf-8")) or {}
    providers_raw = raw.get("providers") or {}
    roles_raw = raw.get("roles") or {}
    if not providers_raw:
        raise ConfigError(f"{cfg_path} 缺 providers 段")
    if not roles_raw:
        raise ConfigError(f"{cfg_path} 缺 roles 段")

    providers: dict[str, ProviderSpec] = {}
    for name, spec in providers_raw.items():
        protocol = spec.get("protocol")
        if not protocol:
            raise ConfigError(f"provider {name!r} 缺 protocol 字段")

        base_url = spec.get("base_url")
        if base_url is not None:
            base_url = _expand_env(base_url)

        key_env = spec.get("api_key_env")
        if not key_env:
            raise ConfigError(
                f"provider {name!r} 缺 api_key_env（密钥必须从环境变量读取，不允许明文）"
            )
        api_key = os.environ.get(key_env)
        if not api_key:
            raise ConfigError(
                f"provider {name!r} 所需环境变量 {key_env} 未设置"
            )

        extra_headers = _expand_env(spec.get("extra_headers") or {})
        providers[name] = ProviderSpec(
            name=name,
            protocol=protocol,
            base_url=base_url,
            api_key=api_key,
            extra_headers=extra_headers,
        )

    roles: dict[str, RoleSpec] = {}
    for name, spec in roles_raw.items():
        prov_name = spec.get("provider")
        if not prov_name:
            raise ConfigError(f"role {name!r} 缺 provider 字段")
        if prov_name not in providers:
            raise ConfigError(
                f"role {name!r} 引用未定义的 provider={prov_name!r}"
            )
        model = spec.get("model")
        if not model:
            raise ConfigError(f"role {name!r} 缺 model 字段")
        params = {k: v for k, v in spec.items() if k not in ("provider", "model")}
        roles[name] = RoleSpec(
            name=name,
            provider=providers[prov_name],
            model=model,
            params=params,
        )

    return Config(roles=roles, providers=providers)
