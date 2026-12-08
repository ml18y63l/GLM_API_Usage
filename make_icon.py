#!/usr/bin/env python3
"""生成 GLM 用量面板的应用图标（app.ico）与预览图。

设计语言取自应用界面本身：
  - 深色圆角磁贴 = 面板深色主题的卡片表面色
  - 上半圆量规  = 5 小时 / 每周限额的进度条隐喻：灰色轨道 + 蓝色已用弧
  - 黄色指针    = 应用中「接近限额」的警示色，指向当前用量位置

用法：  py make_icon.py
输出：  app.ico（16–256 八档尺寸）、icon_preview.png（256 原大 + 16px 放大对照）
依赖：  Pillow（Anaconda 自带）
"""

import io
import math
import struct

from PIL import Image, ImageDraw

SIZES = [256, 128, 64, 48, 32, 24, 20, 16]  # ico 内各档尺寸
SS = 8  # 超采样倍数：所有几何按 8 倍绘制后缩回，得到平滑边缘
USED = 0.42  # 图标里指针/蓝色弧所示的用量（纯装饰定值）

# 调色板（与应用深色主题一致）
TILE_TOP = (36, 36, 36)      # 磁贴渐变顶 #242424
TILE_BOTTOM = (21, 21, 21)   # 磁贴渐变底 #151515
TILE_BORDER = (48, 48, 48)   # 磁贴描边 #303030
TRACK = (51, 69, 94)         # 轨道 #33455e
ENDCAP = (61, 83, 117)       # 轨道端点 #3d5375
FILL = (51, 140, 237)        # 已用弧 #338ced（应用深色主题主色）
NEEDLE = (251, 179, 21)      # 指针 #fbb315（应用警示色）
HUB_DOT = (23, 23, 23)


def lerp(a, b, t):
    return tuple(round(a[i] + (b[i] - a[i]) * t) for i in range(3))


def draw_icon(size):
    """按最终渲染尺寸 size 绘制图标（内部 8 倍超采样后 LANCZOS 缩回）。"""
    N = size * SS
    img = Image.new("RGBA", (N, N), (0, 0, 0, 0))

    # 圆角磁贴（Windows 11 磁贴观感）：竖向微渐变 + 细描边
    grad = Image.new("RGB", (N, N))
    gdr = ImageDraw.Draw(grad)
    for y in range(N):
        gdr.line([(0, y), (N, y)], fill=lerp(TILE_TOP, TILE_BOTTOM, y / (N - 1)))
    radius = N * 0.225
    mask = Image.new("L", (N, N), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, N - 1, N - 1], radius=radius, fill=255)
    img.paste(grad, (0, 0), mask)

    d = ImageDraw.Draw(img)
    bw = max(1, round(N * 0.006))
    d.rounded_rectangle(
        [bw // 2, bw // 2, N - 1 - bw // 2, N - 1 - bw // 2],
        radius=radius - bw / 2, outline=TILE_BORDER, width=bw,
    )

    # 长度换算：按最终尺寸取值再乘超采样倍数；小尺寸保留最低像素宽，保证 16px 下仍可辨认
    def px(frac, min_final=0.0):
        return max(frac * size, min_final) * SS

    cx, cy = 0.5 * N, 0.585 * N
    thick = px(0.085, 1.6)   # 弧的粗细
    r_mid = px(0.310)        # 弧中线半径
    bbox = [cx - r_mid, cy - r_mid, cx + r_mid, cy + r_mid]

    # 轨道：上半圆（180°→360°，Pillow 角度顺时针、0 指向右）
    d.arc(bbox, 180, 360, fill=TRACK, width=int(thick))
    for ang in (180, 360):
        a = math.radians(ang)
        ex = cx + r_mid * math.cos(a)
        ey = cy + r_mid * math.sin(a)
        rr = thick * 0.62
        d.ellipse([ex - rr, ey - rr, ex + rr, ey + rr], fill=ENDCAP)

    # 已用弧：从左端画到 42% 处
    end_angle = 180 + 180 * USED
    d.arc(bbox, 180, end_angle, fill=FILL, width=int(thick))

    # 指针：从轴心指向已用弧末端（当前读数位置），黄色，略收窄的针尖
    ang = math.radians(end_angle)
    ddx, ddy = math.cos(ang), math.sin(ang)
    tip_r = r_mid - thick / 2 - px(0.012)
    base_r = px(0.020)
    w = px(0.042, 1.3)
    bx, by = cx - ddx * base_r, cy - ddy * base_r
    tx, ty = cx + ddx * tip_r, cy + ddy * tip_r
    qx, qy = -ddy, ddx
    hw = w / 2
    d.polygon(
        [
            (bx + qx * hw, by + qy * hw),
            (tx + qx * hw * 0.55, ty + qy * hw * 0.55),
            (tx - qx * hw * 0.55, ty - qy * hw * 0.55),
            (bx - qx * hw, by - qy * hw),
        ],
        fill=NEEDLE,
    )

    # 轴心：黄帽 + 深色心点（16px 下心点不足 1px 时自动省略）
    hr = px(0.055, 1.7)
    d.ellipse([cx - hr, cy - hr, cx + hr, cy + hr], fill=NEEDLE)
    dot = px(0.024)
    if dot >= 0.5 * SS:
        d.ellipse([cx - dot, cy - dot, cx + dot, cy + dot], fill=HUB_DOT)

    resample = Image.Resampling.LANCZOS
    return img.resize((size, size), resample)


def pack_ico(entries):
    """把 [(size, png_bytes)] 打包成 ICO（PNG 条目，Vista+ 均支持）。"""
    n = len(entries)
    header = struct.pack("<HHH", 0, 1, n)
    offset = 6 + 16 * n
    directory = b""
    blobs = b""
    for size, blob in entries:
        w = 0 if size >= 256 else size
        directory += struct.pack("<BBBBHHII", w, w, 0, 0, 1, 32, len(blob), offset)
        blobs += blob
        offset += len(blob)
    return header + directory + blobs


def main():
    icons = {}
    for size in SIZES:
        im = draw_icon(size)
        buf = io.BytesIO()
        im.save(buf, "PNG")
        icons[size] = buf.getvalue()

    ico = pack_ico([(s, icons[s]) for s in SIZES])
    with open("app.ico", "wb") as f:
        f.write(ico)
    print(f"app.ico 已生成：{len(ico)} 字节，含 {len(SIZES)} 档尺寸 {SIZES}")

    # 回读校验 ICO 结构
    with open("app.ico", "rb") as f:
        data = f.read()
    _, typ, cnt = struct.unpack("<HHH", data[:6])
    assert typ == 1 and cnt == len(SIZES), "ICO 头部校验失败"
    for i in range(cnt):
        w, h, _, _, planes, bpp, blen, off = struct.unpack("<BBBBHHII", data[6 + 16 * i : 6 + 16 * (i + 1)])
        assert data[off : off + 4] == b"\x89PNG" and blen == len(data[off : off + blen])
        print(f"  {w or 256}x{h or 256}  planes={planes} bpp={bpp}  {blen}B  PNG ok")

    # 预览图：左 256 原大，右 16px 邻近放大 8 倍（模拟桌面小图标的可读性）
    big = Image.open(io.BytesIO(icons[256])).convert("RGBA")
    small = Image.open(io.BytesIO(icons[16])).convert("RGBA").resize(
        (128, 128), Image.Resampling.NEAREST
    )
    sheet = Image.new("RGB", (560, 300), (207, 212, 218))
    sheet.paste(big, (22, 22), big)
    sheet.paste(small, (330, 86), small)
    sheet.save("icon_preview.png")
    print("icon_preview.png 已生成")


if __name__ == "__main__":
    main()
