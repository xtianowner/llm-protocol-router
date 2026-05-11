"""测试配置加载（含边界）"""
from __future__ import annotations

from pathlib import Path

import pytest

from llm_protocol_router import Config, ConfigError, load_config


def _write(p: Path, body: str) -> None:
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(body, encoding="utf-8")


@pytest.fixture
def project(tmp_path, monkeypatch):
    """干净的临时项目根 + 干净 env。"""
    # 清掉可能影响的 env 变量
    for k in [
        "ANTHROPIC_API_KEY",
        "OPENAI_API_KEY",
        "DEEPSEEK_API_KEY",
        "DEEPSEEK_BASE_URL",
        "MY_HDR",
    ]:
        monkeypatch.delenv(k, raising=False)
    return tmp_path


# ---------- 正常路径 ----------

def test_load_basic(project, monkeypatch):
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-xxx")
    monkeypatch.setenv("DEEPSEEK_API_KEY", "sk-ds-xxx")
    monkeypatch.setenv("DEEPSEEK_BASE_URL", "https://api.deepseek.com/v1")
    _write(project / "models.yaml", """
providers:
  anthropic_official:
    protocol: anthropic
    base_url: https://api.anthropic.com
    api_key_env: ANTHROPIC_API_KEY
  deepseek:
    protocol: openai
    base_url: ${DEEPSEEK_BASE_URL}
    api_key_env: DEEPSEEK_API_KEY
roles:
  reasoning:
    provider: anthropic_official
    model: claude-opus-4-7
    max_tokens: 4096
  fast:
    provider: deepseek
    model: deepseek-chat
    temperature: 0.3
""")
    cfg = load_config(project)
    assert isinstance(cfg, Config)
    assert cfg.role("reasoning").model == "claude-opus-4-7"
    assert cfg.role("reasoning").provider.protocol == "anthropic"
    assert cfg.role("reasoning").params == {"max_tokens": 4096}
    assert cfg.role("fast").provider.base_url == "https://api.deepseek.com/v1"
    assert cfg.role("fast").provider.api_key == "sk-ds-xxx"


def test_dotenv_loaded_and_env_expands(project, monkeypatch):
    monkeypatch.delenv("DEEPSEEK_API_KEY", raising=False)
    monkeypatch.delenv("DEEPSEEK_BASE_URL", raising=False)
    _write(project / ".env", """
DEEPSEEK_API_KEY=from-dotenv
DEEPSEEK_BASE_URL=https://x.example/v1
""")
    _write(project / "models.yaml", """
providers:
  ds:
    protocol: openai
    base_url: ${DEEPSEEK_BASE_URL}
    api_key_env: DEEPSEEK_API_KEY
roles:
  fast:
    provider: ds
    model: deepseek-chat
""")
    cfg = load_config(project)
    assert cfg.role("fast").provider.api_key == "from-dotenv"
    assert cfg.role("fast").provider.base_url == "https://x.example/v1"


def test_existing_env_not_overridden_by_dotenv(project, monkeypatch):
    monkeypatch.setenv("DEEPSEEK_API_KEY", "from-os-env")
    _write(project / ".env", "DEEPSEEK_API_KEY=from-dotenv\n")
    _write(project / "models.yaml", """
providers:
  ds:
    protocol: openai
    api_key_env: DEEPSEEK_API_KEY
roles:
  fast:
    provider: ds
    model: deepseek-chat
""")
    cfg = load_config(project)
    assert cfg.role("fast").provider.api_key == "from-os-env"


def test_extra_headers_env_expansion(project, monkeypatch):
    monkeypatch.setenv("DEEPSEEK_API_KEY", "k")
    monkeypatch.setenv("MY_HDR", "hdr-value")
    _write(project / "models.yaml", """
providers:
  ds:
    protocol: openai
    api_key_env: DEEPSEEK_API_KEY
    extra_headers:
      X-Custom: "${MY_HDR}"
roles:
  fast:
    provider: ds
    model: deepseek-chat
""")
    cfg = load_config(project)
    assert cfg.role("fast").provider.extra_headers == {"X-Custom": "hdr-value"}


# ---------- 边界 / 错误 ----------

def test_missing_models_yaml(project):
    with pytest.raises(ConfigError, match="找不到配置文件"):
        load_config(project)


def test_role_undefined(project, monkeypatch):
    monkeypatch.setenv("K", "v")
    _write(project / "models.yaml", """
providers:
  p:
    protocol: openai
    api_key_env: K
roles:
  fast:
    provider: p
    model: m
""")
    cfg = load_config(project)
    with pytest.raises(ConfigError, match="角色 'nope' 未在"):
        cfg.role("nope")


def test_missing_provider_field_on_role(project, monkeypatch):
    monkeypatch.setenv("K", "v")
    _write(project / "models.yaml", """
providers:
  p:
    protocol: openai
    api_key_env: K
roles:
  fast:
    model: m
""")
    with pytest.raises(ConfigError, match="缺 provider 字段"):
        load_config(project)


def test_missing_protocol(project, monkeypatch):
    monkeypatch.setenv("K", "v")
    _write(project / "models.yaml", """
providers:
  p:
    api_key_env: K
roles:
  fast:
    provider: p
    model: m
""")
    with pytest.raises(ConfigError, match="缺 protocol"):
        load_config(project)


def test_missing_api_key_env(project):
    _write(project / "models.yaml", """
providers:
  p:
    protocol: openai
roles:
  fast:
    provider: p
    model: m
""")
    with pytest.raises(ConfigError, match="缺 api_key_env"):
        load_config(project)


def test_env_var_not_set(project, monkeypatch):
    monkeypatch.delenv("MISSING_KEY", raising=False)
    _write(project / "models.yaml", """
providers:
  p:
    protocol: openai
    api_key_env: MISSING_KEY
roles:
  fast:
    provider: p
    model: m
""")
    with pytest.raises(ConfigError, match="MISSING_KEY 未设置"):
        load_config(project)


def test_invalid_protocol(project, monkeypatch):
    monkeypatch.setenv("K", "v")
    _write(project / "models.yaml", """
providers:
  p:
    protocol: gemini
    api_key_env: K
roles:
  fast:
    provider: p
    model: m
""")
    with pytest.raises(ConfigError, match="protocol='gemini'"):
        load_config(project)


def test_role_refs_undefined_provider(project, monkeypatch):
    monkeypatch.setenv("K", "v")
    _write(project / "models.yaml", """
providers:
  p:
    protocol: openai
    api_key_env: K
roles:
  fast:
    provider: ghost
    model: m
""")
    with pytest.raises(ConfigError, match="引用未定义的 provider"):
        load_config(project)


def test_role_missing_model(project, monkeypatch):
    monkeypatch.setenv("K", "v")
    _write(project / "models.yaml", """
providers:
  p:
    protocol: openai
    api_key_env: K
roles:
  fast:
    provider: p
""")
    with pytest.raises(ConfigError, match="缺 model 字段"):
        load_config(project)


def test_base_url_env_expansion_missing(project, monkeypatch):
    monkeypatch.setenv("K", "v")
    monkeypatch.delenv("MISSING_BASE", raising=False)
    _write(project / "models.yaml", """
providers:
  p:
    protocol: openai
    base_url: ${MISSING_BASE}
    api_key_env: K
roles:
  fast:
    provider: p
    model: m
""")
    with pytest.raises(ConfigError, match="MISSING_BASE 未设置"):
        load_config(project)


def test_missing_providers_section(project):
    _write(project / "models.yaml", "roles: {}\n")
    with pytest.raises(ConfigError, match="缺 providers"):
        load_config(project)


def test_missing_roles_section(project, monkeypatch):
    monkeypatch.setenv("K", "v")
    _write(project / "models.yaml", """
providers:
  p:
    protocol: openai
    api_key_env: K
""")
    with pytest.raises(ConfigError, match="缺 roles"):
        load_config(project)
