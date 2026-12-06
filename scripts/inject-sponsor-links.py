#!/usr/bin/env python3
"""把官网页面中的捐赠链接占位符替换为环境变量里的真实地址。

占位符形如 {{SPONSOR_IFDIAN_URL}}，真实地址只存在于 CI 的 secret 中，
不会写入仓库提交记录。替换后若仍有未处理的占位符则直接失败。
"""

import os
import sys
from html import escape
from pathlib import Path

SITE_PATH = Path("_site/index.html")

# 占位符名与对应环境变量名一一对应
KEYS = (
    "SPONSOR_IFDIAN_URL",
    "SPONSOR_ALIPAY_URL",
    "SPONSOR_ALIPAY_DEEPLINK",
)


def main() -> int:
    if not SITE_PATH.exists():
        print(f"缺少待部署页面: {SITE_PATH}", file=sys.stderr)
        return 1

    text = SITE_PATH.read_text(encoding="utf-8")

    for key in KEYS:
        value = os.environ.get(key, "").strip()
        if not value:
            print(f"缺少环境变量: {key}", file=sys.stderr)
            return 1
        token = "{{" + key + "}}"
        if token not in text:
            print(f"未找到占位符: {token}", file=sys.stderr)
            return 1
        # URL 含 & 时需转义为 HTML 实体，避免破坏属性解析
        text = text.replace(token, escape(value, quote=True))
        print(f"已注入 {key}")

    if "{{SPONSOR_" in text:
        print("仍有未替换的占位符", file=sys.stderr)
        return 1

    SITE_PATH.write_text(text, encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
