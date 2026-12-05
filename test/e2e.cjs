// End-to-end check: loads the unpacked extension in Chromium against test/site.
// Run: npm run build && npm test   (first time: npx playwright install chromium)
const { chromium } = require("playwright");
const http = require("http"),
    fs = require("fs"),
    path = require("path");
const EXT = path.resolve(__dirname, ".."),
    SITE = path.join(__dirname, "site");
const serve = (port) =>
    http
        .createServer((q, r) => {
            const f = path.join(
                SITE,
                q.url === "/" ? "index.html" : q.url.split("?")[0]
            );
            if (!fs.existsSync(f)) {
                r.writeHead(404);
                return r.end();
            }
            r.writeHead(200, {
                "content-type": f.endsWith(".html")
                    ? "text/html"
                    : f.endsWith(".js")
                      ? "text/javascript"
                      : "image/png",
            });
            r.end(fs.readFileSync(f)); // no CORS headers on purpose
        })
        .listen(port);
const s1 = serve(8081),
    s2 = serve(8082);
const fail = [];
const check = (ok, msg) => {
    console.log(ok ? "PASS" : "FAIL", msg);
    if (!ok) fail.push(msg);
};
(async () => {
    const ctx = await chromium.launchPersistentContext("", {
        executablePath: process.env.CHROME_PATH, // optional; defaults to playwright's chromium
        headless: true,
        args: [
            `--disable-extensions-except=${EXT}`,
            `--load-extension=${EXT}`,
            "--enable-unsafe-swiftshader",
            "--use-angle=swiftshader",
        ],
    });
    const cdn = [];
    await ctx.route("**/*", (route) => {
        const u = route.request().url();
        if (/jsdelivr|^https?:\/\/(?!127\.0\.0\.1)/.test(u)) {
            cdn.push(u);
            return route.abort();
        }
        route.continue();
    });
    let [sw] = ctx.serviceWorkers();
    sw ??= await ctx.waitForEvent("serviceworker");
    await new Promise((r) => setTimeout(r, 1500));
    await sw.evaluate(async () => {
        const { ["hb-settings"]: s } =
            await chrome.storage.sync.get("hb-settings");
        await chrome.storage.sync.set({
            "hb-settings": { ...s, unblurImages: true },
        });
    });
    const page = await ctx.newPage();
    const logs = [];
    page.on("console", (m) => logs.push(m.text()));
    await page.goto("http://127.0.0.1:8081/");
    await page.waitForTimeout(15000);
    const st = await page.evaluate(() => ({
        hbAttrs: [...document.querySelectorAll("*")]
            .flatMap((e) =>
                [...e.attributes].map((a) => `${e.tagName}:${a.name}`)
            )
            .filter((n) => /data-h/i.test(n)),
        same: document.getElementById("same").className,
        cross: document.getElementById("cross").className,
        vid: {
            cls: document.getElementById("vid").className,
            co: document.getElementById("vid").getAttribute("crossorigin"),
            w: document.getElementById("vid").getAttribute("width"),
            loads: window.vidLoads,
            playing: !document.getElementById("vid").paused,
        },
        styleTags: document.querySelectorAll("style").length,
        adopted: document.adoptedStyleSheets.length,
    }));
    console.log(JSON.stringify(st, null, 1));
    check(st.hbAttrs.length === 0, "no data-h* attributes written to the DOM");
    check(
        st.styleTags === 0 && st.adopted >= 1,
        "CSS via adoptedStyleSheets, no <style> in head"
    );
    check(
        !/hb-blur/.test(st.same),
        "same-origin safe image: verdict arrived, not blurred"
    );
    check(
        !/hb-blur/.test(st.cross),
        "cross-origin (no CORS) safe image: verdict arrived, not blurred"
    );
    check(
        st.vid.co === null &&
            st.vid.w === "320" &&
            st.vid.loads === 1 &&
            st.vid.playing,
        "video untouched: no crossorigin, size kept, not reloaded, playing"
    );
    check(
        !/hb-blur-temp/.test(st.vid.cls),
        "video pre-blur removed after first frame verdict"
    );
    check(
        !logs.some((l) =>
            /Error while processing image|Error loading models/.test(l)
        ),
        "no image/model errors in page console"
    );
    check(
        !cdn.some((u) => /jsdelivr/.test(u)),
        "no CDN model requests (works offline)"
    );
    // hover through an overlay
    await page.evaluate(() =>
        document.getElementById("same").classList.add("hb-blur")
    );
    await page.waitForTimeout(400);
    const before = await page.evaluate(
        () => getComputedStyle(document.getElementById("same")).filter
    );
    await page.mouse.move(128, 128);
    await page.mouse.move(130, 130);
    await page.waitForTimeout(2000);
    const after = await page.evaluate(() => [
        document.getElementById("same").className,
        getComputedStyle(document.getElementById("same")).filter,
    ]);
    console.log("hover before:", before, "after:", after);
    check(
        !/blur\(0px\)/.test(before) &&
            /hb-hover/.test(after[0]) &&
            /blur\(0px\)/.test(after[1]),
        "unblur on hover works under an overlay div"
    );
    if (logs.length)
        console.log(
            "--- page console (first 15)\n" + logs.slice(0, 15).join("\n")
        );
    await ctx.close();
    s1.close();
    s2.close();
    process.exit(fail.length ? 1 : 0);
})().catch((e) => {
    console.error(e);
    process.exit(2);
});
