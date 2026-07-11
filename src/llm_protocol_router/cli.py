"""命令行入口：llm-protocol-router

子命令：
    init [target_dir]   把打包内置的模板（models.yaml / .env）拷到目标目录（默认当前目录），
                        并把 ".env" 追加进 .gitignore（若尚未忽略）。

只依赖标准库，无额外依赖。
"""
from __future__ import annotations

import argparse
import sys
from importlib.resources import files
from pathlib import Path


def _copy_template(src_text: str, dest: Path, *, force: bool) -> bool:
    """把模板文本写到 dest；存在且未 --force 时跳过。返回是否实际写入。"""
    if dest.exists() and not force:
        print(f"  跳过（已存在，使用 --force 覆盖）/ skip (exists, use --force): {dest.name}")
        return False
    dest.write_text(src_text, encoding="utf-8")
    print(f"  写入 / wrote: {dest.name}")
    return True


def _ensure_gitignore(target: Path) -> None:
    """把 ".env" 追加进 target/.gitignore（若尚未忽略）。"""
    gitignore = target / ".gitignore"
    existing = ""
    if gitignore.exists():
        existing = gitignore.read_text(encoding="utf-8")
        lines = {ln.strip() for ln in existing.splitlines()}
        if ".env" in lines:
            return
    prefix = "" if existing == "" or existing.endswith("\n") else "\n"
    with gitignore.open("a", encoding="utf-8") as fh:
        fh.write(f"{prefix}.env\n")
    print("  追加 .env 到 .gitignore / appended .env to .gitignore")


def cmd_init(args: argparse.Namespace) -> int:
    target = Path(args.target_dir).resolve()
    target.mkdir(parents=True, exist_ok=True)

    templates = files("llm_protocol_router").joinpath("templates")
    models_text = templates.joinpath("models.yaml").read_text(encoding="utf-8")
    env_text = templates.joinpath(".env.example").read_text(encoding="utf-8")

    print(f"初始化到 / initializing into: {target}")
    _copy_template(models_text, target / "models.yaml", force=args.force)
    _copy_template(env_text, target / ".env", force=args.force)
    _ensure_gitignore(target)

    print("\n下一步 / next steps:")
    print("  1. 编辑 .env，至少填入 ANTHROPIC_API_KEY（默认 reasoning 角色只需这一个）。")
    print("     Edit .env and set at least ANTHROPIC_API_KEY")
    print("     (the default 'reasoning' role only needs this).")
    print("  2. 按需裁剪 models.yaml 的 roles / providers。")
    print("     Trim roles / providers in models.yaml as needed.")
    print("  3. from llm_protocol_router import ChatClient; ChatClient(role='reasoning')")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="llm-protocol-router",
        description="Protocol-agnostic LLM client scaffolding CLI.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    init = sub.add_parser(
        "init",
        help="把内置模板（models.yaml / .env）拷到目标目录 / copy bundled templates into a dir",
    )
    init.add_argument(
        "target_dir",
        nargs="?",
        default=".",
        help="目标目录（默认当前目录）/ target directory (default: current dir)",
    )
    init.add_argument(
        "--force",
        action="store_true",
        help="覆盖已存在的文件 / overwrite existing files",
    )
    init.set_defaults(func=cmd_init)
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
