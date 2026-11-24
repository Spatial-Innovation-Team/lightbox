# /// script
# dependencies = ["playwright"]
# ///
"""Render the viewer headless, hover and zoom a panel, re-sort, and print console errors.

Usage: uv run scripts/check_render.py NAME [URL=http://localhost:8791/viewer.html]
Writes NAME_loaded.png, NAME_zoomed.png and NAME_sorted.png.
First run only: uvx playwright install chromium
"""
import sys, asyncio
from playwright.async_api import async_playwright

name = sys.argv[1]
url = sys.argv[2] if len(sys.argv) > 2 else "http://localhost:8791/viewer.html"
LOAD_MS = 40000  # 12 WebGL panels render slowly without a GPU


async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(args=["--use-gl=angle", "--use-angle=swiftshader", "--enable-webgl",
                                          "--ignore-gpu-blocklist", "--enable-unsafe-swiftshader"])
        pg = await b.new_page(viewport={"width": 1800, "height": 1100})
        logs = []
        pg.on("console", lambda m: logs.append(f"{m.type}: {m.text}") if m.type == "error" else None)
        pg.on("pageerror", lambda e: logs.append(f"pageerror: {e}"))
        await pg.goto(url, wait_until="load", timeout=120000)
        await pg.wait_for_timeout(LOAD_MS)
        await pg.screenshot(path=f"{name}_loaded.png")
        await pg.mouse.move(250, 200)
        # A plain wheel scrolls the grid; Ctrl + wheel zooms the section under the mouse.
        await pg.keyboard.down("Control")
        await pg.mouse.wheel(0, -500)
        await pg.keyboard.up("Control")
        await pg.wait_for_timeout(5000)
        await pg.screenshot(path=f"{name}_zoomed.png")
        # Sort lives in a toolbar popover; the toolbar is sticky, so click it by position.
        sort = await pg.locator('.qc-groupbar button[aria-label^="Sort"]').bounding_box()
        await pg.mouse.click(sort["x"] + sort["width"] / 2, sort["y"] + sort["height"] / 2)
        await pg.get_by_role("button", name="Ascending").click()
        await pg.wait_for_timeout(LOAD_MS)
        await pg.screenshot(path=f"{name}_sorted.png")
        print("\n".join(dict.fromkeys(logs))[:3000])
        await b.close()

asyncio.run(main())
