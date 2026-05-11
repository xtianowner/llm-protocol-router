"""模块异常。"""


class AIClientError(Exception):
    """模块根异常。"""


class ConfigError(AIClientError):
    """配置加载/校验错误。"""


class ProviderError(AIClientError):
    """provider 调用失败（HTTP / SDK 错误）。"""


class UnsupportedProtocolError(AIClientError):
    """models.yaml 中 protocol 字段不识别。"""
