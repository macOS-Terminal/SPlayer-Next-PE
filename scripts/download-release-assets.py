#!/usr/bin/env python3
"""从 GitHub Release 下载构建产物到指定目录。

正式版 Release 建为草稿，gh release download 不会列出草稿资源，
因此直接走 REST API 列举 assets 并逐个下载。
"""

import json
import os
import sys
import urllib.request

# 与 Package 产物后缀一致
PUBLISHABLE_SUFFIXES = (
    ".exe",
    ".dmg",
    ".zip",
    ".AppImage",
    ".deb",
    ".rpm",
    ".tar.gz",
    ".pkg.tar.zst",
    ".apk",
)

API = "https://api.github.com"


def request(url: str, token: str, accept: str = "application/vnd.github+json"):
    """发起带鉴权的 GET 请求并返回响应体"""
    req = urllib.request.Request(
        url,
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": accept,
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "splayer-publish",
        },
    )
    with urllib.request.urlopen(req) as resp:
        return resp.read()


def download(url: str, token: str, target: str) -> None:
    """下载单个资源到本地，网络中断时自动重试"""
    last_error: Exception | None = None
    for _ in range(5):
        try:
            data = request(url, token, "application/octet-stream")
            with open(target, "wb") as fh:
                fh.write(data)
            return
        except Exception as error:  # 网络抖动或连接中断时重试
            last_error = error
            print(f"  下载中断，重试中: {error}")
    raise last_error if last_error else RuntimeError(f"下载失败: {url}")


def main() -> int:
    if len(sys.argv) < 4:
        print("用法: download-release-assets.py <repo> <tag> <outDir>", file=sys.stderr)
        return 1

    repo, tag, out_dir = sys.argv[1], sys.argv[2], sys.argv[3]
    token = os.environ.get("GH_TOKEN", "")
    if not token:
        print("缺少 GH_TOKEN", file=sys.stderr)
        return 1

    os.makedirs(out_dir, exist_ok=True)

    # 草稿 Release 不在 tags 端点返回，改为列举全部再按 tag 匹配
    releases = json.loads(request(f"{API}/repos/{repo}/releases?per_page=100", token))
    release_id = None
    for item in releases:
        if item.get("tag_name") == tag:
            release_id = item["id"]
            break
    if release_id is None:
        print(f"未找到 tag 为 {tag} 的 Release", file=sys.stderr)
        return 1
    print(f"Release id: {release_id}")

    assets = json.loads(
        request(f"{API}/repos/{repo}/releases/{release_id}/assets?per_page=100", token)
    )

    count = 0
    for asset in assets:
        name = asset["name"]
        if not name.endswith(PUBLISHABLE_SUFFIXES):
            continue
        target = os.path.join(out_dir, name)
        print(f"下载 {name}")
        download(asset["url"], token, target)
        count += 1

    print(f"共下载 {count} 个产物")
    return 0 if count else 1


if __name__ == "__main__":
    sys.exit(main())
