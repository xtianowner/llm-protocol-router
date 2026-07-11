"""模块异常。"""


class AIClientError(Exception):
    """模块根异常。"""


class ConfigError(AIClientError):
    """配置加载/校验错误。"""


class MissingEnvVarError(ConfigError):
    """引用的环境变量未设置——环境状态类缺口（非 yaml 结构错误）。

    加载期按 provider 记录、不阻断；绑定该 provider 的角色被实际使用时才上抛。
    """


class ProviderError(AIClientError):
    """provider 调用失败（HTTP / SDK 错误）。"""

    def __init__(self, *args, status_code: int | None = None):
        super().__init__(*args)
        self.status_code = status_code


class UnsupportedProtocolError(AIClientError):
    """models.yaml 中 protocol 字段不识别。"""
