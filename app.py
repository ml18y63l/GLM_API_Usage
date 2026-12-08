#!/usr/bin/env python3
"""GLM 团队版用量面板 —— 本地服务器

零依赖（仅 Python 标准库）。作用：
  1. 在本机提供 index.html / style.css / app.js
  2. 代理 /api/quota 请求到智谱团队版额度接口（浏览器直连会有 CORS 限制）

用法：
  Windows:  py app.py            （或双击 start.bat）
  macOS/Linux:  python3 app.py

可选：
  --port 9000        指定端口（默认从 8787 起找可用端口）
  GLM_PANEL_NO_BROWSER=1   启动时不自动打开浏览器
"""

import json
import os
import sys
import threading
import urllib.error
import urllib.request
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOST = "127.0.0.1"
PORT_PREFERENCES = list(range(8787, 8797))
UPSTREAM_URL = "https://open.bigmodel.cn/api/monitor/usage/quota/limit?type=2"
UPSTREAM_TIMEOUT = 15  # 秒

BASE_DIR = os.path.dirname(os.path.abspath(__file__))

STATIC_FILES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/favicon.ico": ("app.ico", "image/x-icon"),
}

CSP = (
    "default-src 'self'; connect-src 'self'; style-src 'self'; script-src 'self'; "
    "img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
)


class Handler(BaseHTTPRequestHandler):
    server_version = "GLMUsagePanel/1.0"
    protocol_version = "HTTP/1.1"

    # ---------- 基础工具 ----------

    def _send(self, status, body, ctype, extra=None):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        for key, value in (extra or {}).items():
            self.send_header(key, value)
        self.end_headers()
        if body:
            self.wfile.write(body)

    def _send_json(self, status, obj, extra=None):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self._send(status, body, "application/json; charset=utf-8", extra)

    # ---------- 静态页面 ----------

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        entry = STATIC_FILES.get(path)
        if entry is None:
            self._send(404, b"not found", "text/plain; charset=utf-8")
            return
        fname, ctype = entry
        try:
            with open(os.path.join(BASE_DIR, fname), "rb") as f:
                body = f.read()
        except OSError:
            self._send(500, b"missing asset", "text/plain; charset=utf-8")
            return
        extra = {"Content-Security-Policy": CSP} if fname == "index.html" else {}
        self._send(200, body, ctype, extra)

    # ---------- 额度查询代理 ----------

    def do_POST(self):
        if self.path.split("?", 1)[0] != "/api/quota":
            self._send(404, b"not found", "text/plain; charset=utf-8")
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
            payload = json.loads(self.rfile.read(length) or b"{}")
        except (ValueError, json.JSONDecodeError):
            self._send_json(400, {"error": "请求体不是合法 JSON"})
            return

        api_key = str(payload.get("apiKey") or "").strip()
        org_id = str(payload.get("orgId") or "").strip()
        proj_id = str(payload.get("projId") or "").strip()
        if not (api_key and org_id and proj_id):
            self._send_json(400, {"error": "缺少凭据：API Key、组织 ID、项目 ID 均必填"})
            return

        status, body, auth_variant = self._query_upstream(api_key, org_id, proj_id)
        # 上游响应原样透传，附 X-Auth-Variant 说明实际生效的鉴权写法
        self._send(status, body, "application/json; charset=utf-8",
                   {"X-Auth-Variant": auth_variant})

    def _upstream_once(self, api_key, org_id, proj_id, use_bearer):
        """团队版额度查询：同路径加 ?type=2，必须带组织/项目两个请求头。

        Authorization 两种写法都被观测过（cc-switch 不加 Bearer，token-monitor 加），
        以无前缀为准；如返回 401 再用 Bearer 兜底一次。
        """
        auth = f"Bearer {api_key}" if use_bearer else api_key
        req = urllib.request.Request(
            UPSTREAM_URL,
            method="GET",
            headers={
                "Authorization": auth,
                "bigmodel-organization": org_id,
                "bigmodel-project": proj_id,
                "Content-Type": "application/json",
                "Accept-Language": "en-US,en",
                "User-Agent": "glm-usage-panel/1.0",
            },
        )
        with urllib.request.urlopen(req, timeout=UPSTREAM_TIMEOUT) as resp:
            return resp.status, resp.read()

    def _body_is_auth_reject(self, body):
        """智谱鉴权失败常以 HTTP 200 + 业务码 401/403 返回（实测）。"""
        try:
            data = json.loads(body)
            return data.get("success") is False and data.get("code") in (401, 403)
        except (ValueError, TypeError):
            return False

    def _query_upstream(self, api_key, org_id, proj_id):
        try:
            status, body = self._upstream_once(api_key, org_id, proj_id, use_bearer=False)
            # 无前缀写法被业务码判定为鉴权失败时，按 issue #6266 的兼容建议用 Bearer 再试一次
            if self._body_is_auth_reject(body):
                try:
                    status, body = self._upstream_once(api_key, org_id, proj_id, use_bearer=True)
                    return status, body, "bearer"
                except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError, OSError):
                    pass
            return status, body, "plain"
        except urllib.error.HTTPError as err:
            body = err.read() or b""
            if err.code in (401, 403):
                try:
                    status, body = self._upstream_once(api_key, org_id, proj_id, use_bearer=True)
                    return status, body, "bearer"
                except urllib.error.HTTPError as err2:
                    return err2.code, err2.read() or b"", "plain"
                except (urllib.error.URLError, TimeoutError, OSError):
                    return err.code, body, "plain"
            return err.code, body, "plain"
        except (urllib.error.URLError, TimeoutError, OSError) as err:
            return 502, json.dumps({"error": f"无法连接智谱服务：{err}"},
                                   ensure_ascii=False).encode("utf-8"), "plain"

    def log_message(self, fmt, *args):
        sys.stderr.write("[%s] %s\n" % (self.log_date_time_string(), fmt % args))


def main(argv):
    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8", errors="replace")
            sys.stderr.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass

    port = None
    if "--port" in argv:
        try:
            port = int(argv[argv.index("--port") + 1])
        except (ValueError, IndexError):
            print("参数错误：--port 需要跟一个端口号")
            sys.exit(2)

    server = None
    chosen = None
    candidates = [port] if port else PORT_PREFERENCES
    for p in candidates:
        try:
            server = ThreadingHTTPServer((HOST, p), Handler)
            chosen = p
            break
        except OSError:
            continue
    if server is None:
        print("错误：候选端口均被占用（8787-8796），请用 --port 指定其他端口。")
        sys.exit(1)

    url = f"http://{HOST}:{chosen}/"
    print("=" * 52)
    print("  GLM 团队版用量面板已启动")
    print(f"  地址：{url}（仅监听本机 127.0.0.1）")
    print("  关闭此窗口或按 Ctrl+C 退出")
    print("=" * 52)

    if os.environ.get("GLM_PANEL_NO_BROWSER") != "1":
        threading.Timer(0.8, lambda: webbrowser.open(url)).start()

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main(sys.argv[1:])
