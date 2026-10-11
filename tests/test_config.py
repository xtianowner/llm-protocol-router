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
    model: claude-opus-4-8
    max_tokens: 4096
  fast:
    provider: deepseek
    model: deepseek-chat
    temperature: 0.3
""")
    cfg = load_config(project)
    assert isinstance(cfg, Config)
    assert cfg.role("reasoning").model == "claude-opus-4-8"
    assert cfg.role("reasoning").provider.protocol == "anthropic"
    assert cfg.role("reasoning").params == {"max_tokens": 4096}
    assert cfg.role("fast").provider.base_url == "https://api.deepseek.com/v1"
    assert cfg.role("fast").provider.api_key == "sk-ds-xxx"


def test_openai_responses_api_is_explicit(project, monkeypatch):
    monkeypatch.setenv("K", "test-key")
    _write(project / "models.yaml", """
providers:
  gateway:
    protocol: openai
    api: responses
    base_url: https://gateway.example/v1
    api_key_env: K
roles:
  reasoning:
    provider: gateway
    model: demo
""")
    cfg = load_config(project)
    assert cfg.role("reasoning").provider.api == "responses"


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


def test_env_var_not_set_recorded_lazily(project, monkeypatch):
    # 环境类缺口不在加载期抛，记录在 config_error；ChatClient 绑定该角色时才抛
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
    cfg = load_config(project)
    assert "MISSING_KEY 未设置" in cfg.providers["p"].config_error
    from llm_protocol_router import ChatClient
    with pytest.raises(ConfigError, match="MISSING_KEY 未设置"):
        ChatClient(role="fast", config=cfg)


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


def test_base_url_env_expansion_missing_recorded_lazily(project, monkeypatch):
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
    cfg = load_config(project)
    assert "MISSING_BASE 未设置" in cfg.providers["p"].config_error
    from llm_protocol_router import ChatClient
    with pytest.raises(ConfigError, match="MISSING_BASE 未设置"):
        ChatClient(role="fast", config=cfg)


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


# ---------- COMP-3: ${VAR} 占位符 ----------

def test_lowercase_placeholder_resolves(project, monkeypatch):
    monkeypatch.setenv("K", "v")
    monkeypatch.setenv("my_base", "https://low.example/v1")
    _write(project / "models.yaml", """
providers:
  p:
    protocol: openai
    base_url: ${my_base}
    api_key_env: K
roles:
  fast:
    provider: p
    model: m
""")
    cfg = load_config(project)
    assert cfg.role("fast").provider.base_url == "https://low.example/v1"


def test_malformed_placeholder_raises(project, monkeypatch):
    monkeypatch.setenv("K", "v")
    _write(project / "models.yaml", """
providers:
  p:
    protocol: openai
    base_url: "${bad-name}"
    api_key_env: K
roles:
  fast:
    provider: p
    model: m
""")
    with pytest.raises(ConfigError, match="Unresolved or malformed placeholder"):
        load_config(project)


# ---------- 仅对被引用的 provider 强制 api_key ----------

def test_unreferenced_provider_missing_key_still_loads(project, monkeypatch):
    monkeypatch.setenv("USED_KEY", "v")
    monkeypatch.delenv("UNUSED_KEY", raising=False)
    _write(project / "models.yaml", """
providers:
  used:
    protocol: openai
    api_key_env: USED_KEY
  unused:
    protocol: openai
    api_key_env: UNUSED_KEY
roles:
  fast:
    provider: used
    model: m
""")
    cfg = load_config(project)
    assert cfg.role("fast").provider.api_key == "v"
    # 未被引用的 provider 仍被构建，但 key 为空，不阻断启动
    assert cfg.providers["unused"].api_key == ""


def test_used_provider_missing_key_raises_at_client_bind(project, monkeypatch):
    monkeypatch.delenv("USED_KEY", raising=False)
    _write(project / "models.yaml", """
providers:
  used:
    protocol: openai
    api_key_env: USED_KEY
roles:
  fast:
    provider: used
    model: m
""")
    cfg = load_config(project)   # 加载不抛
    from llm_protocol_router import ChatClient
    with pytest.raises(ConfigError, match="USED_KEY"):
        ChatClient(role="fast", config=cfg)


def test_partially_configured_multi_provider_no_cross_blocking(project, monkeypatch):
    # 回归：双 provider 各带一个角色，只配好其中一列的 key 时，
    # 已配好的角色必须可正常构建（不被另一列的缺口连坐拖死），
    # 未配好的角色在构建时精确报自己的缺口。
    monkeypatch.setenv("GOOD_KEY", "v")
    monkeypatch.delenv("BAD_KEY", raising=False)
    _write(project / "models.yaml", """
providers:
  good:
    protocol: openai
    api_key_env: GOOD_KEY
  bad:
    protocol: anthropic
    api_key_env: BAD_KEY
roles:
  fast:
    provider: good
    model: m1
  reasoning:
    provider: bad
    model: m2
""")
    cfg = load_config(project)
    from llm_protocol_router import ChatClient
    c = ChatClient(role="fast", config=cfg)      # 已配好的一列正常工作
    assert c.model == "m1"
    with pytest.raises(ConfigError, match="BAD_KEY"):
        ChatClient(role="reasoning", config=cfg)


# ---------- CORR-7: extra_headers 值强制 str ----------

def test_extra_headers_numeric_value_coerced_to_str(project, monkeypatch):
    monkeypatch.setenv("K", "v")
    _write(project / "models.yaml", """
providers:
  p:
    protocol: openai
    api_key_env: K
    extra_headers:
      X-Version: 2
roles:
  fast:
    provider: p
    model: m
""")
    cfg = load_config(project)
    assert cfg.role("fast").provider.extra_headers == {"X-Version": "2"}
